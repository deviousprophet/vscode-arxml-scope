# Implement â€” demand-first scheduling

Depends on `12-16-index-validation-liveness` (priority classes, no-repaint) and
`12-16-workspace-scale-index` (windows, stamps). Stop if either is not landed.

## 1. Measure

- [x] Record on the synthetic workspace fixture: time from opening a file until
      its own projection is `indexed` today, and the position of its package
      siblings in the build order (e.g. "sibling of the open file parsed at 87% of
      the build"). Write both numbers here; they are the baseline.

## 2. Demand set

Files: `src/host/indexService.ts`
Tests: `src/test/extension/indexService.test.ts`

- [x] `prioritize(uri)` from `registerOpenDocument` and save marks the file plus
      same-package/include-group files as a `Set<string>` with a demand revision.
- [x] Cap `DEMAND_MAX_FILES = 200`: above cap keep opened file + its directory and
      record truncation for status text.
- [x] Extend the set once the opened file is indexed and the engine reports
      definition/reference targets (reuse the existing reverse map).
- [x] Test: opened + 2 siblings in set; unrelated file not; cap truncation reported.

## 3. Priority class wiring

Files: `src/host/engine/engineWorkspace.ts` (and the queue from liveness child)
Tests: `src/test/extension/indexEngineWorkspace.test.ts`

- [x] Add `demand` class between interactive and background; background drains
      only when no interactive request in `IDLE_MS = 750`, checked between 4 MiB
      batches.
- [x] Test: queue 50 background files, open one document, assert the demand file's
      `loadMany`/`doc.open` frames precede â‰¥90% of the background frames (frame
      order assertion; 90% is the threshold).

## 4. Build window ordering

Files: `src/host/indexService.ts`

- [x] Per 4 MiB batch inside each window: take demand head first, then background;
      on demand change recompute head, never restart the build.
- [x] `buildGeneration` remains the only cancellation mechanism; no partial batch
      is left half-applied.

## 5. Validation demand order

Files: `src/host/validationService.ts`
Tests: `src/test/extension/validationLifecycle.test.ts`

- [x] Process demand files first inside the validation pass/slice loop (or spend
      validation budget on demand files first); publish demand file diagnostics
      before the rest.
- [x] Test: snapshot of N files â†’ demand file diagnostics published first.

## 6. Observability

Files: `src/host/indexService.ts`, `src/host/engineStatus.ts`

- [x] Progress payload `{ priority, demandPending, demandFiles }`; status tooltip
      shows it; one boot-log line per demand reorder.

## 7. Correctness

- [x] Test: demand-first build on synthetic workspace produces the same
      `stats()`/snapshot as a discovery-order build.
- [x] Test: preemption during a window leaves no file reported `indexed` without
      its projection.
- [x] Freshness: demand re-read invalidates cached projection before next lookup.

## 8. Validate

- [x] `npm run check-types`, `npm run lint`
- [ ] `npm test` (index, validation, supervisor)
- [ ] `npm run engine:smoke`, `npm run rust:test`
- [ ] Manual at 100 MB: open the large file during a full rebuild; its rows and
      cross-file lookups answer first; build completes.

## Rollback point

Removing `demand` from the ordering predicate returns to
`index-validation-liveness` behaviour. Demand set and progress fields are additive.

## Implementation record

Summary: implemented demand-first scheduling for the workspace index build and validation publication. `IndexService` derives a demand set (opened/saved file + same-directory indexable siblings, extended once indexed with engine definition/reference targets via the reverse map), caps it at `DEMAND_MAX_FILES = 200` (over-cap keeps the opened file + directory only and reports truncation), exposes `demandSet()`, `demandRevision`, and `progress()` `{ priority, demandPending, demandFiles }`, shows demand size/truncation in the status tooltip, and logs one boot-log line per demand reorder. The build loop orders pending work by priority then discovery order in ≤4 MiB batches, recomputing the demand head between batches without restarting; `buildGeneration` remains the only cancellation mechanism. `EngineWorkspace` uses a priority queue (`interactive > demand > background`); `EngineClient` adds the `demand` lane and gates explicit background build frames for `IDLE_MS = 750`. `ValidationService` processes files demand-first in `advanceSlices` and publishes demand-file diagnostics first.

### Files modified

- `src/host/indexService.ts`
- `src/host/engine/engineClient.ts`
- `src/host/engine/engineWorkspace.ts`
- `src/host/engine/coreEngine.ts`
- `src/host/validationService.ts`
- `src/extension.ts`
- `src/test/extension/indexService.test.ts`
- `src/test/extension/indexEngineWorkspace.test.ts`
- `src/test/extension/validationLifecycle.test.ts`
- `src/test/support/fakeIndexService.ts`

### Measure numbers (synthetic workspace fixture)

Fixture: 16 files from `buildEcucArxml('left', { moduleCount: 1 })`, each 2,250,222 bytes (total 36,003,552 bytes): 13 in `aa-backlog/`, and `zz-package/{open,sib1,sib2}.arxml`; real `dist/engine/win32-x64/arxml-engine.exe`; temporary bundled harness (removed after measuring) with `MEASURE_WS`/`MEASURE_ENGINE`; baseline from `git archive HEAD src`.

- Baseline (discovery order): `MEASURE files=16 totalBytes=36003552 ownIndexedMs=501.4 ownLoadWaitedMs=38.4 ownBuildPos=14/16 siblingPositions=sib1.arxml=15/16@716.3ms,sib2.arxml=16/16@716.3ms buildTotalMs=716.6 buildFrames=16`
- After (demand-first): `MEASURE files=16 totalBytes=36003552 ownIndexedMs=38.4 ownLoadWaitedMs=33.2 ownBuildPos=3/16 siblingPositions=sib1.arxml=4/16@222.8ms,sib2.arxml=5/16@267.6ms buildTotalMs=770.7 buildFrames=16`
- Frame-order gate: queue 50 background `index.loadMany` frames + demand `index.loadMany` + `doc.open`: `total=52 demandPos=2 docPos=1 afterDemand=49 afterDoc=49 beforeDemand=1 threshold=45`; 49/50 = 98% ≥ 90% gate **PASS**; preemption bound one in-flight background frame.
- Validation harness (mirrors VALID-15): `validation order=file:///demand.arxml,file:///bg1.arxml,file:///bg2.arxml counts=1,1,1`, outcome `published`, diagnostics 3 — demand published first.
- Full commands and harness details are in `.trellis/tasks/12-16-demand-first-scheduling/research/report.md`.

### Commands / results

- `npm run check-types` — passed.
- `npm run lint` — passed (exit 0; existing-style `curly` warnings only, no errors; design lint passed).
- `node esbuild.js` — passed (three bundles built).
- `npm test` / `npm run compile` — not run per dispatch; orchestrator runs host/full gates after integration.
- `npm run engine:smoke` / `npm run rust:test` — not run: no Rust changes and per dispatch focused checks; orchestrator runs.
- Temporary bundled harnesses (in-worktree, removed): measure baseline/after, frame order, validation order as recorded above.

### Acceptance mapping

- Demand set + cap + truncation: `prioritize` from `registerOpenDocument`, `markProjectionStable`, watcher `schedule`; tests `prioritize marks the opened file and its directory siblings, not unrelated files`, `demand cap keeps the opened directory only and reports truncation`.
- Target extension: `scheduleDemandExtension`/`collectDemandTargets` using `definitionEntry`/`resolveTarget`/`referencesFor`/`definitionUsers`.
- Priority class + idle gate: `EngineClient` demand lane and `IDLE_MS = 750` background gate; `EngineWorkspace` priority queue; frame-order test in `indexEngineWorkspace.test.ts` (98% ≥ 90%).
- Build ordering + preemption safety: `collectRebuildFiles` ≤4 MiB batches with demand head recompute; tests `demand-first rebuild batches put demand files first and match a clean build`, `a preempted rebuild never reports a file indexed without its projection`.
- Validation demand order: `orderFilesDemandFirst`, `orderDiagnosticsDemandFirst`, `lastPublishedFiles()`; VALID-15 test.
- Observability: `IndexService.progress()`, `IndexProgress`, tooltip `Demand: ...`, one `log` line per demand reorder, extension wiring.
- Freshness: `a demand re-read supersedes the cached projection before the next lookup`.

### Unresolved risks / notes

- No include-glob setting exists under `arxmlScope.index` beyond fixed `**/*.arxml` + `exclude`; same-package siblings are non-excluded indexable `.arxml` files in the same directory.
- Idle gate applies to explicitly background build frames (`priority: 'background'`); legacy default background lookups are not delayed, preserving interactive lookup latency.
- Existing `EcucCustomEditorProvider.noteStableSave` callback is not invoked by the provider; direct save marks (`markProjectionStable`) and watcher changes prioritize. Provider save behavior left unchanged to avoid scope creep.
- Unit tests were type-checked and their core scheduling/frame-order/validation logic exercised via temporary bundled harnesses; the VS Code test suite was not run locally per dispatch, so orchestrator host gates remain the authoritative `npm test` run.

