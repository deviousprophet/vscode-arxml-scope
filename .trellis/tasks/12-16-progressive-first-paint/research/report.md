# Implementation report — progressive first paint

## Summary of changes

1. **Per-frame engine delivery.** `EngineClient.requestStream`/`send` now accept an
   optional `onChunk` callback, invoked from `complete()` for every chunk frame
   (including the last) before the request resolves. Existing array return
   behaviour is unchanged.
2. **Row pass-through.** `CoreEngine.documentRows(docId, options, onChunk?)` parses
   each `doc.rows` chunk and forwards `{ rows, total, last }` while still returning
   the flattened `EcucRow[]`. `EngineSupervisor.documentRows` and the proxy returned
   by `createEngineSupervisor` forward the callback inside `withDocument`.
3. **Streaming provider push.** `ecucCustomEditorProvider.push()` posts the
   `document` header once, then posts each engine chunk as its own `documentRows`
   batch as it arrives (`seq` increments, final chunk `last: true`) followed by a
   `parseProgress` message (final phase `ready`). A `document.version !== revision`
   guard stops stale stream posts. The TypeScript fallback batches also emit
   `parseProgress`. Boot log now records `first-chunk` and `last-chunk` times.
4. **Protocol + progress UI.** Added
   `{ type: 'parseProgress'; revision; phase: 'rows' | 'ready'; rowsDone; rowsTotal? }`
   to `EditorProviderToWebview` and the provider-message type set. The page clears
   progress on `ready`/completion and shows `parsing N/M rows` (or `parsing N rows`)
   via a new `EditorToolbar.setProgress` path using the existing toolbar status slot.
5. **Incremental prefix install.** `RowBatchStore.accept` now returns
   `{ rows, complete }` for newly drained contiguous prefixes (or `undefined` when
   stale/duplicate/gapped). `treeQuery` gained an incremental `createFlattenStream`
   that keeps open braces across prefixes and closes them on `complete`.
   `synthetic.ts` gained `createSyntheticDocumentBuilder` with persistent line
   builders/lines/rowLine/folding state; `buildSyntheticDocument` reuses it.
   `editorMonaco.ts` installs the first prefix and appends later prefixes with
   copy-on-write local overlays, cursor preservation, incremental row indexes,
   selection preservation while rows are still streaming, and draft remapping
   deferred to completion.
6. **Watchdog.** `BootPhases.progress()` restarts the ready timeout like
   `scriptStarted()`; provider calls it on the first rows/progress sent.

## Files modified

- `src/host/engine/engineClient.ts`
- `src/host/engine/coreEngine.ts`
- `src/host/engine/engineSupervisor.ts`
- `src/host/ecucCustomEditorProvider.ts`
- `src/host/bootWatchdog.ts`
- `src/webviewProtocol.ts`
- `src/webview/rowBatches.ts`
- `src/webview/render/treeQuery.ts`
- `src/webview/monaco/synthetic.ts`
- `src/webview/editorMonaco.ts`
- `src/webview/components/toolbar/toolbar.ts`
- `src/test/extension/engineProcessMachine.test.ts`
- `src/test/extension/engineSupervisor.test.ts`
- `src/test/extension/bootWatchdogPhases.test.ts`
- `src/test/webview/rowBatches.test.ts`
- `src/test/webview/syntheticDocument.test.ts`
- `src/test/webview/protocol.test.ts`

## Verification commands run

- `npm run check-types` — passed (exit 0)
- `npm run lint` — passed (exit 0)
- `node esbuild.js` — passed (exit 0)
- Focused mocha run from a temporary out-of-tree compile (`npx tsc -p . --outDir <temp>`,
  no worktree `out/` written) on `rowBatches.test.js`, `syntheticDocument.test.js`,
  `protocol.test.js`, `bootWatchdogPhases.test.js`, `engineProcessMachine.test.js`,
  `engineSupervisor.test.js` — **53 passing**
- Page/component mocha spot checks (`bootOrder`, `editorDisabled`, `toolbar`,
  `sidebar`, `detailsSaveGesture`, `detailsSaveWiring`, `semanticTokens`,
  `syscondPalette`) — **54 passing**

Per task instructions, full `npm test`, `npm run compile`, and the host E2E/100 MB
proof were not run in this worktree.

## Acceptance criteria mapping

- **Per-frame delivery:** `EngineClient.requestStream` callback invoked from
  `complete()` before resolve; fake-engine test asserts chunk 1 reaches the callback
  before resolve and at least ~120 ms before chunk 2.
- **Rows pass-through:** `CoreEngine`/supervisor callback forwarding covered by
  `documentRows forwards each chunk...`; returned flattened rows still match.
- **Progress while parsing:** `parseProgress` protocol message added; provider posts
  one per batch (latest phase `ready` with full `rowsDone`); page renders non-blocking
  `parsing N/M rows` line and removes it on ready/completion.
- **First rows painted before stream end:** page installs each contiguous prefix as
  it drains (`rebuildRows` first prefix, `appendRowPrefix` subsequent prefixes).
  Flagged continuation E2E gate still to run.
- **Final model identical:** incremental synthetic-builder test asserts deep equality
  of text, lines/spans, rowLine map and folding ranges vs all-at-once build across
  brace-splitting chunks; module-gap streaming test also included.
- **Watchdog:** `progress()` restarts ready timer; test covers slow streaming mount
  without ready warning.
- **Revision safety:** provider stops posting when `document.version !== revision`;
  page ignores `documentRows` for older revisions and `rowBatches.begin(newRevision)`
  resets the store; `RowBatchStore` tests cover stale revision/begin reset.
- **Gates:** `check-types`, `lint`, `esbuild` green; full unit/rust/host gates deferred
  to orchestrator.

## Unresolved risks / notes

- 100 MB E2E timings and numeric gates were not recorded because host E2E runs are
  deferred to the orchestrator/full pipeline; instrumentation for first/last chunk
  timestamps is in the provider log.
- `src/test/extension/customEditorHarness.ts` contains no protocol message doubles in
  this tree (only document/editor opening helpers), so no edit was needed there;
  protocol-runtime shapes are checked via `protocol.test.ts` and `check-types`.
- `rowBatches.accept` now returns an object rather than the full accumulated rows;
  all in-repo call sites were updated, and existing TREE-07..11 tests were updated
  deliberately to the new incremental contract.
