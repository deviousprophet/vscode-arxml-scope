# Design — runtime recovery, progressive/incremental engine, workspace scale

## Layering

```
webview page (Monaco) --postMessage--> host provider --CoreEngine--> supervisor --EngineClient --> engine
 find cache/dedup rows/push/revision   sessions/doc ids    process + doc ids    pending map    1 blocking loop
```

The engine is one blocking stdio loop (`rust/arxml-engine/src/main.rs:202-242`). The
host writes one request frame at a time and waits for its last chunk before sending
the next; `EngineClient.send` is the single chokepoint every op passes through.
Consequences used throughout:

- Any latency seen by the user is: queue wait in the host + engine work of
  requests already sent. A host-side scheduler that sees every op can bound the
  extra wait to **one in-flight engine frame**.
- `EngineWorkspace` only wraps `index.*` ops (`engineWorkspace.ts:19-33,91-155`).
  Interactive `doc.*`, `text.*`, `diff.*`, `copy.*` go `EngineSupervisor.withDocument/
  withEngine → CoreEngine` directly. A scheduler placed in `EngineWorkspace` cannot
  order them.
- `EngineClient.requestStream` resolves only after the `last` chunk
  (`engineClient.ts:207-214,316-330`). "Streaming" today means frames are collected
  then flat-mapped. Per-frame delivery needs a callback in `EngineClient`.
- `MAX_FRAME = 64 * 1024 * 1024` (`engineClient.ts:82`), frame check at `:118-124`.
  The 56 MiB threshold is only the *document text* upload path; one `index.load`
  body is one frame, so a ~100 MB `index.load` is rejected.

## Invariants to restore or introduce

- **I1 — One live engine document per open editor (host).** The dispose path must be
  able to close the id an in-flight.open produces; `forget` must close too.
  `LiveDocument.opening` is *not* needed: host ids are allocated only after
  `engine.openDocument` resolves (`engineSupervisor.ts:212-215`), so provider-side
  `await session.engineOpening` then close the produced id is the whole fix.
- **I2 — Recoverable engine without a window reload.** `restart()` already clears
  `failures`/`failedProcess` and reconnects (`engineSupervisor.ts:194-206`) and is
  wired to `Restart Engine` (`engineStatus.ts:40-49,74-75`). The gap is message text
  ("reload the window") and wiring the panel's Reload / open action to `restart()`
  when `state === 'failed'`. Do not add a duplicate `recover()`.
  Quarantine must attribute a *replay* crash: `openInProcess` currently restores
  `activeUri` in `finally` and never sets `failedUri` (`:677-695`), so a crash
  during replay names nothing. Set `failedUri` from the replay target around that
  call instead of dropping `?? activeUri` (`:724`).
- **I3 — Every user-visible request settles exactly once.** Page dedup keys are
  released on result, error, timeout or invalidation; host `handleFind` answers in
  `finally`.
- **I4 — Interactive ops never wait behind background index/validation batches.**
  One host priority queue (interactive > demand > background) at the `EngineClient`
  boundary; index work yields between 4 MiB batches; background only when idle.
- **I5 — Semantic degradation is explained, and parity is proven before changing
  pairing.**
- **I6 — Rows are installable incrementally once frame streaming exists**; page
  model append must match `buildSyntheticDocument` output (header/braces/gaps/
  annotations), not just append text lines.
- **I7 — One revision, host-owned.** `document.version` is the only revision on
  rows/matches; no engine-side revision is invented. Partial answers state it.
- **I8 — Demand-first ordering** applies to both index and validation work.

## Verified facts (evidence)

| Fact | Evidence |
|---|---|
Open go-chunked above 56 MiB | `coreEngine.ts:315-317,330-355`
100 MB `index.load` body is one frame > 64 MiB → rejected | `coreEngine.ts:417-419`, `engineClient.ts:82,118-124`, `main.rs:33` (512 MiB doc cap at `:37`)
`doc.index` projects from an open document in chunks | `main.rs:583-592`, `coreEngine.ts:413-419`
Dispose closes only a defined id; `forget` drops without close | `ecucCustomEditorProvider.ts:636-654`
Id assigned after `await` | `ecucCustomEditorProvider.ts:1786-1793`
`failed` rejects until `restart()`; `restart()` exists and is wired | `engineSupervisor.ts:194-206,506-509,763-774`, `engineStatus.ts:40-49,74-75`
`crashedDocumentUri = failedUri ?? activeUri`; `activeUri` restored in `finally` everywhere | `engineSupervisor.ts:209-226,696,724`
`recordFile` does not notify; rebuild notifies once | `indexService.ts:637-648,789-798`
Validation debounces a notification storm to one pass + one rerun | `validationService.ts:311-340`
Validation pass awaits `snapshotAsync()` queued behind index work | `validationService.ts:343-366`, `engineWorkspace.ts:116-118,198-220`
Index notify triggers provider `push()` in every open panel | `ecucCustomEditorProvider.ts:617`, `push` `:496-538`
Page accepts equal revision and rebuilds rows | `editorMonaco.ts:3200-3209,3239-3263`
`recordFile` stores only counts/lineStarts, not `FileIndex` | `indexService.ts:789-798`
Single-file `load` does not reset; `loadMany` resets via `loadBatches` batch 0 | `engineWorkspace.ts:162-175`
Host edits go `doc.update` → `apply_value_edit`/`apply_field_edit` + `diff_rows` | `mod.rs:121-149`, `main.rs:996-1029`
Host never calls `doc.resync` | no `resync` under `src/host`
Model is nested `EcucDocumentModel` with global path/suffix index | `ecuc/mod.rs:34-41,64-65,93-107`
Search is a full per-query scan; regex Unicode case-insensitive; UTF-16 offsets | `search.rs:6,105-118,205-278`
`requestStream` collects until last chunk | `engineClient.ts:207-257,316-330`
`doc.rows` builds all rows then chunks | `main.rs:550-579`
`activeUri` restored; `openInProcess` never sets `failedUri` | `engineSupervisor.ts:659-695,724`
`Restart Engine` command exists | `engineStatus.ts:40-49,74-75`
`ROW_BATCH = 2_000` | `webviewProtocol.ts:59`
Diff budget/fallback and page notice | `diff.rs:895,900,1315-1379`, `diffMonaco.ts:727-733,751`
`nativeFindRequested` leaked on no answer; find cache invalidation sites | `editorMonaco.ts:2344-2357,2460-2468,2135,2310,2474,2936,3349`
`applyNativeFindResult` already caches before widget-state guard | `editorMonaco.ts:2411-2418,2456`
`handleFind` awaits `engineOpening` outside try; `openEngineDocument` catches open errors | `ecucCustomEditorProvider.ts:946-962,1816-1826`
Defect list for `index-validation-liveness` draft contradicted by above | this table

## Corrections to the first plan draft

- "Terminal `failed` after 5 crashes, only reload clears": wrong, `Restart Engine` is
  wired to `restart()`; keep only message/UX wiring.
- "Wrong quarantine hits last-used doc; drop `?? activeUri`": idle exit has no
  `activeUri` (restored in `finally`); the real bug is missing attribution on replay
  crash, fix by setting `failedUri` in `openInProcess`.
- "`LiveDocument.opening`": impossible as designed; provider-side await suffices.
- "notify per file in `recordFile`; N validation passes per rebuild": wrong;
  validation already collapses storms to one pass + rerun. The real issues are
  validation `snapshotAsync` queued behind index loads and `notify → push()`
  repainting open editors.
- "`doc.resync` reparses whole doc": host never calls resync; edits go `doc.update`
  with local value/field fast paths. Rework incremental parse around structural
  edits + fallback reporting; no new `TextEdit` type colliding with `apply_change`.
- "Progressive paint streams engine chunks": `requestStream` collects all frames;
  need an `EngineClient` per-frame callback first. Acceptance must gate parse
  progress signals, not only time-to-first-row.
- "Lane split in `EngineWorkspace`": it sees only `index.*`; scheduler goes at
  `EngineClient.send` / supervisor boundary.
- "Multi-window rebuild via `loadMany` per window": each call resets batch 0; use
  reset-once-per-build semantics or per-file `load`.
- "100 MB open-doc indexed above the cap": single `index.load` frame exceeds the
  64 MiB cap and is rejected; needs chunked index load (or explicit skip + notice).
  This gap is owned by `workspace-scale-index`.
- Incorrect early citations corrected in the table above: `DEFAULT_MAX_RESTARTS`
  `:66`, `ROWS_PER_CHUNK` `main.rs:32`, `DATAGRAM_LIMIT` `coreEngine.ts:315`,
  `MAX_DOCUMENT` `main.rs:37`, `ROW_BATCH` 2000.

## Cross-cutting decisions

- One host priority queue at the `EngineClient` boundary (`send`). Bound on
  interactive wait = one in-flight engine frame. No engine-side priority queue
  (needs protocol v2/threading).
- Validation runs only when index revision or config changed, and reads the
  snapshot through the same queue but does not start a new full pass while a build
  is in progress (`whenEngineIndexSynced` exists; use its result to defer, not to
  wait behind a snapshot that is itself queued).
- Editor repaint is driven by document text changes, not index revisions: the
  provider `push` subscription must compare the data the panel consumes (selected
  definition/details for the current node) before posting.
- Revision stays `document.version`; `findResult` gains `revision` and optional
  `partial`.
- All fixtures named: large document = `ARXML_LARGE_DOC_PROOF_MIB=100` harness
  fixture (`largeDocumentProof.test.ts:91,97`); synthetic workspace = a builder
  from `src/test/benchmarks/ecucLargeFixture.ts` (`buildEcucArxml`) over N files;
  semantic diff = `src/test/benchmarks/diffSemanticBenchmark.ts` and
  `src/test/core/diffModel.test.ts` fixtures.

## Verification strategy

- Unit: supervisor state machine (`engineSupervisor.test.ts`), find request
  bookkeeping (`src/test/webview/findBridge.test.ts`, `rowBatches.test.ts`),
  validation scheduling (`validationLifecycle.test.ts`), priority queue unit test.
- E2E: new `openCloseReopen.test.ts` in `src/test/extension` using
  `customEditorHarness.ts`; large fixture proof via `largeDocumentProof.test.ts`.
- Rust: `cargo test` for search fixtures, diff parity fixtures and any engine
  change; `engine:smoke`.
- Commands must run `npm run compile-tests` before any direct `npx vscode-test`
  invocation (`pretest` is bypassed otherwise).

## Rollout / rollback

Each child lands independently; no persisted state except the workspace index
cache, which is disable-by-not-loading. Rollback per child; parent merges after E2E
and gates green.
