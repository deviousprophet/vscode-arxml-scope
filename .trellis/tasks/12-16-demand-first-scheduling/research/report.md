# Demand-first scheduling — implementation report

Branch: `fix/editor-runtime-recovery-demand-first-scheduling` (worktree `.trellis` task `12-16-demand-first-scheduling`).

## Summary

Implemented demand-first scheduling for the workspace index build and validation publication:

- `IndexService` now derives a demand set (`root + same-directory indexable siblings`, then engine-reported definition/reference targets) with a demand revision, a `DEMAND_MAX_FILES = 200` cap (over-cap keeps the opened file + its directory and reports truncation), a `progress()` payload `{ priority, demandPending, demandFiles }`, demand size/truncation in the status tooltip, and one boot-log line per demand reorder.
- The build loop iterates pending files by priority then discovery order per ≤4 MiB batch (`BATCH_BYTES` / `windowBytes`), recomputing the demand head between batches on demand changes without restarting the build. `buildGeneration` remains the only cancellation mechanism; batches are applied completely or skipped.
- `EngineWorkspace` has a priority queue (`interactive > demand > background`), and `EngineClient` has a `demand` lane plus the `IDLE_MS = 750` gate for explicitly background build frames, checked between frames/batches.
- `ValidationService` processes files demand-first inside `advanceSlices` and publishes demand-file diagnostics first, with `lastPublishedFiles()` for the test assertion.
- Added tests for demand set membership/exclusion/cap/logging, build ordering + clean-build equality, preemption safety, freshness, frame order (≥90% gate), and validation publication order.

## Measure-first evidence (exact fixture and commands)

Temporary harness (inside the worktree, removed after measuring) bundled with `node node_modules/esbuild/bin/esbuild ... --platform=node --format=cjs --external:vscode`, using the real engine `dist/engine/win32-x64/arxml-engine.exe` and a fake `vscode` workspace stub. Baseline was built from `git archive HEAD src` into `.tmp-measure/baseline` and run with the same harness after fixing the stub's URI `path` to POSIX form.

- Fixture: 16 files written with `buildEcucArxml('left', { moduleCount: 1 })` from `src/test/benchmarks/ecucLargeFixture.ts`; each 2,250,222 bytes, total 36,003,552 bytes (~34.3 MiB). Layout: 13 files under `aa-backlog/`, and `zz-package/{open,sib1,sib2}.arxml`. The open file is registered while the first `loadMany` batch is in flight; sibling position is among all 16 build-loaded files.
- Commands: `node node_modules/esbuild/bin/esbuild .tmp-measure/measure.ts --bundle --platform=node --format=cjs --outfile=.tmp-measure/measure.cjs --external:vscode` (and the same for `.tmp-measure/baseline/measure.ts`), then `node .tmp-measure/run.cjs` with `MEASURE_WS=<worktree>/.tmp-measure/ws` and `MEASURE_ENGINE=<worktree>/dist/engine/win32-x64/arxml-engine.exe`.
- Baseline (discovery-order build):
  `MEASURE files=16 totalBytes=36003552 ownIndexedMs=501.4 ownLoadWaitedMs=38.4 ownBuildPos=14/16 siblingPositions=sib1.arxml=15/16@716.3ms,sib2.arxml=16/16@716.3ms buildTotalMs=716.6 buildFrames=16`
- After (demand-first):
  `MEASURE files=16 totalBytes=36003552 ownIndexedMs=38.4 ownLoadWaitedMs=33.2 ownBuildPos=3/16 siblingPositions=sib1.arxml=4/16@222.8ms,sib2.arxml=5/16@267.6ms buildTotalMs=770.7 buildFrames=16`
- Result: own projection indexed 38.4 ms after open (baseline 501.4 ms; 92.3% shorter); opening file's build position 3/16 (baseline 14/16); siblings at 4/16 = 25% and 5/16 = 31.25% of build frames (baseline 15/16 = 93.75% and 16/16 = 100%).

Frame-order gate (same protocol logic as the new `indexEngineWorkspace.test.ts` test, run through a temporary bundled harness): queue 50 background `index.loadMany` frames, one demand `index.loadMany`, one `doc.open`:
`frame order: total=52 demandPos=2 docPos=1 afterDemand=49 afterDoc=49 beforeDemand=1 threshold=45`
- Gate ≥90% of 50 background frames = 45 required; demand preceded 49 background frames (98%), `doc.open` preceded 49 (98%); only one in-flight background frame preceded demand. **Gate passes.**

Validation demand-order check through a temporary bundled harness mirroring the new lifecycle test (`duplicateModules` per file, demand file last in snapshot): `validation order=file:///demand.arxml,file:///bg1.arxml,file:///bg2.arxml counts=1,1,1`, outcome `published`, diagnostics 3. Demand diagnostics published first.

## Files modified

- `src/host/indexService.ts` — demand set/cap/revision/progress/log, extension targets via engine reverse map, per-batch build ordering, save/watcher prioritize, status tooltip demand line, demand-priority load.
- `src/host/engine/engineClient.ts` — `demand` lane, optional request priority, `IDLE_MS = 750` background build gate, timer/failure cleanup.
- `src/host/engine/engineWorkspace.ts` — priority queue `interactive > demand > background`, priority plumbing on `load`/`loadMany`, `whenIdle` waiters.
- `src/host/engine/coreEngine.ts` — optional `WorkPriority` forwarded to `index.load`/`index.loadMany` and chunked upload frames.
- `src/host/validationService.ts` — demand-first file ordering in `advanceSlices`, demand-first diagnostic publication, `lastPublishedFiles()`.
- `src/extension.ts` — boot-log channel created earlier and wired as `IndexService` `log` callback.
- `src/test/extension/indexService.test.ts` — demand-set/cap/log tests, demand-first build/correctness/progress test, preemption invariant test, freshness test; `countLoadMany` forwards priority.
- `src/test/extension/indexEngineWorkspace.test.ts` — frame-order test (50 background frames vs demand/doc.open, ≥90% gate, one in-flight frame bound).
- `src/test/extension/validationLifecycle.test.ts` — VALID-15 demand diagnostics published first.
- `src/test/support/fakeIndexService.ts` — `demandFiles`/`demandSet` for validation test control.

## Acceptance mapping

| Requirement | Implementation / evidence |
|---|---|
| Measure baseline (own projection indexed time, sibling position) | Recorded above: 501.4 ms own; siblings 15/16, 16/16 |
| `prioritize(uri)` from register/open/save: file + package siblings; cap 200; truncation reported | `prioritize` called from `registerOpenDocument`, `markProjectionStable`, and watcher `schedule`; `computeDemandBase`/`recomputeDemand`/`setDemand`; tests `prioritize marks...`, `demand cap...`; tooltip/log assert `truncated` |
| Extend set once indexed with definition/reference targets (reverse map) | `scheduleDemandExtension`/`collectDemandTargets` using `definitionEntry`, `resolveTarget`, `referencesFor`, `definitionUsers`; triggered from `recordFile` and `prioritize` |
| `demand` class between interactive and background; background idle gate `IDLE_MS=750`; checked between 4 MiB batches | `EngineClient` lanes/queues and gated background frames; `EngineWorkspace` priority queue; 4 MiB batches flush via `loadMany`; frame-order test passes 98% ≥ 90% with one in-flight frame |
| Per 4 MiB batch inside window take demand head then background; demand change recomputes head, no restart; `buildGeneration` only cancellation; no partial batch | `collectRebuildFiles` loop with `takeNext`/`refreshDemandHead`/`flushBatch`; batching ≤ `min(windowBytes, 4 MiB)`; tests `demand-first rebuild batches...`, `a preempted rebuild never reports...` |
| Validation processes/publishes demand files first | `orderFilesDemandFirst` in `advanceSlices`, `orderDiagnosticsDemandFirst` in `publish`; VALID-15 test and harness |
| Progress payload `{priority, demandPending, demandFiles}` + tooltip demand size + one boot-log line per reorder | `IndexService.progress()`, `IndexProgress`, tooltip `Demand: ...`, `log` option and extension wiring; test assertions |
| Correctness same stats/snapshot as discovery-order; preemption projection invariant; freshness re-read supersedes cache | `demand-first rebuild ... matches clean build`; preemption test; freshness test |
| Gates | `npm run check-types` passed; `npm run lint` passed (0 errors; existing-style curly warnings only); `node esbuild.js` passed. `npm test`/`npm run compile` deliberately not run per dispatch (orchestrator runs host/full gates). Rust untouched, so Rust tests were not run. |

## Unresolved risks / notes

- No configurable include glob exists under `arxmlScope.index` beyond the fixed `**/*.arxml` discovery glob and `exclude`; same-package siblings are therefore non-excluded indexable `.arxml` files in the same directory. Report if a dedicated include-glob setting was expected.
- The `IDLE_MS = 750` gate is applied to explicitly background build frames (`priority: 'background'`), not legacy default background lookups, so interactive lookups after a document action are not delayed. Demand and interactive lanes are never gated.
- `IndexService.markProjectionStable` and watcher change scheduling call `prioritize`; the existing `EcucCustomEditorProvider.noteStableSave` callback was already never invoked in the provider, so provider save-as still relies on its existing behavior; direct save marks/watcher changes prioritize.
- Unit tests were authored and type-checked, and their scheduling/frame-order/validation logic was exercised via temporary bundled harnesses, but the VS Code test suite was not run locally per the dispatch instruction; the orchestrator runs `npm test` after integration.
- `demandTargets` extension queries are best-effort and skipped once per demand revision; engine failures are ignored without failing the index build.
