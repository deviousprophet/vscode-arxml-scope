# Implement — progressive-first-paint

Order matters: per-frame delivery + progress first, then prefix install.

## 1. Measure first

- [ ] Instrument the provider's existing `[boot] <file> rows Nms batches N`
      log to also record time-to-first-chunk (when `documentRows` callback fires
      first) and time-to-last-chunk.
- [ ] Record baseline for the 100 MB fixture
      (`ARXML_LARGE_DOC_PROOF=1 ARXML_LARGE_DOC_PROOF_MIB=100`; run
      `npm run compile-tests` first) in this file.

## 2. EngineClient per-frame callback

Files: `src/host/engine/engineClient.ts`
Tests: `src/test/extension/engineProcessMachine.test.ts`

- [ ] Add optional `onChunk?: (chunk: EngineChunk) => void` to `send` /
      `requestStream` options and invoke it inside `complete()` as each chunk
      arrives (before resolving on last). Keep array return for existing callers.
- [ ] Test: fake engine writes two frames with a delay; the callback observes
      frame 1 before frame 2 is written.

## 3. Rows pass-through

Files: `src/host/engine/coreEngine.ts`, `src/host/engine/engineSupervisor.ts`,
`src/host/ecucCustomEditorProvider.ts`

- [ ] `documentRows(docId, options, onChunk?)` on `CoreEngine` and supervisor
      forwards per-chunk rows (parse JSON array per chunk) and still returns the
      flattened array for existing callers.
- [ ] Provider `push()` posts each chunk as a `documentRows` batch as it arrives;
      keep the `revision` guard so a newer revision stops posting; send the
      `document` header once before the stream starts.

## 4. Protocol: progress message

Files: `src/webviewProtocol.ts`, `src/webview/editorMonaco.ts`,
`src/test/extension/customEditorHarness.ts`

- [ ] Add `{ type: 'parseProgress'; revision: number; phase: 'rows' | 'ready';
      rowsDone: number; rowsTotal?: number }` to the host->page union and harness
      doubles.
- [ ] Provider posts it once per batch (including first ready signal with full
      rowsDone). `rowsTotal` from engine `chunk.total`.
- [ ] Page renders a non-blocking progress line while streaming; remove on ready.

## 5. Page installs contiguous prefixes

Files: `src/webview/rowBatches.ts`, `src/webview/editorMonaco.ts`,
`src/webview/monaco/synthetic.ts`
Tests: `src/test/webview/rowBatches.test.ts`, `syntheticDocument.test.ts`

- [ ] Change `RowBatchStore.accept` to return `{ rows, complete }` for each
      newly drained contiguous prefix; update existing tests deliberately.
- [ ] Factor `buildSyntheticDocument` to support appending new rows from a prefix
      (same `appendFlatItem` loop; extend `builders`, `rowLine`, `folding`, brace
      lines, module gaps, comments, trailing newline).
- [ ] Add an append/repaint path in `editorMonaco.ts` that extends the model from
      the new prefix instead of `rebuildRows`; at `complete` do a final
      `applyRows` only if equality test needs it (prefer no full rebuild).
- [ ] Test: incremental build of the fixture's rows equals `buildSyntheticDocument`
      over all rows byte-for-byte (text, line count, `rowLine`, foldingRanges).

## 6. Watchdog and status

Files: `src/host/bootWatchdog.ts`, `src/host/ecucCustomEditorProvider.ts`
Tests: `src/test/extension/bootWatchdogPhases.test.ts`

- [ ] Add `progress(): void` to `BootPhases` that restarts the ready timer; call
      it on the first `documentRows`/`parseProgress` send.
- [ ] Test: page slow to mount but streaming → no ready timeout warning.
- [ ] Status bar/title shows "parsing N/M rows" while streaming.

## 7. Validate

- [ ] Unit: `rowBatches.test.ts`, `syntheticDocument.test.ts`,
      `engineProcessMachine.test.ts`, `bootWatchdogPhases.test.ts`.
- [ ] E2E: large fixture timings: time-to-first-row, progress observed, compare
      to time-to-complete (gate: first-row ≤ 50% of complete; record numbers).
- [ ] `npm run check-types`, `npm run lint`, `npm test`.

## Rollback points

Steps 2-4 alone fix "looks hung" with no model change. Step 5 is the visible
prefix install and is a separate commit.

## Integration evidence (orchestrator)

- Opt-in 100 MB proof passed after fixing its stale config key to the registered `arxmlScope.ecuc.editor.largeFileMB`: `ARXML_LARGE_DOC_PROOF=1 ARXML_LARGE_DOC_PROOF_MIB=100 npx vscode-test --grep "LARGE-DOCUMENT-PROOF" --timeout 900000` -> 2 passing (46 s).
- Engine-boundary measurement on the 107,014,362-byte / 47-module fixture: 289,379 rows in 73 streamed chunks; first chunk at 2,728 ms and complete at 4,328 ms (ratio 0.63 at the engine boundary). Page paint time-to-first-row vs time-to-complete was not separately instrumented under the headless host, so the <=50% page-paint gate remains unproven; row batches, progress, watchdog restart and revision guards are covered by the passing unit/host tests.
