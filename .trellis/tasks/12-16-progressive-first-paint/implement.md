# Implement — progressive-first-paint

Order matters: streaming must reach the page before the page can install partially.

## 1. Measure first

- [ ] Instrument the provider's `postRowBatches` log (already exists:
      `[boot] <file> rows Nms batches N`) to also record time-to-first-batch and
      how long `documentRows` took before batch 1.
- [ ] Record baseline numbers for the 100 MB fixture in this file
      (`ARXML_LARGE_DOC_PROOF_MIB=100`; see parent prd "Scale target").

## 2. Stream engine chunks to the host (no buffering)

Files: `src/host/engine/coreEngine.ts`, `engineSupervisor.ts`

- [ ] Add an optional `onChunk: (rows: EcucRow[]) => void` parameter to
      `documentRows` (keep the array return for existing callers).
- [ ] Implement it with `client.requestStream` + per-chunk callback instead of
      `await` then `flatMap`.
- [ ] Supervisor passes the callback through `withDocument`.

## 3. Post rows as they arrive

Files: `src/host/ecucCustomEditorProvider.ts`

- [ ] `push()` posts each chunk as its own `documentRows` batch as soon as it
      arrives; keep the `revision` guard so a newer revision aborts the loop.
- [ ] Emit the new progress message (step 4) between chunks; keep yielding with
      `setImmediate`.
- [ ] Do not send `documentRows` with `last: true` twice on a cancelled stream.

## 4. Protocol: progress message

Files: `src/webviewProtocol.ts`, `src/webview/editorMonaco.ts`

- [ ] Add `{ type: 'parseProgress'; revision; rowsDone; rowsTotal?; phase: 'scan' | 'rows' | 'ready' }`
      (host → page). Add it to the union, the shell default and the test doubles.
- [ ] Page renders a non-blocking progress line in the existing status/empty
      state; do not block the editor.

## 5. Page installs contiguous prefixes

Files: `src/webview/rowBatches.ts`, `src/webview/editorMonaco.ts`

- [ ] Change `accept` to return the drained contiguous prefix each call plus a
      `complete` flag, instead of `undefined` until the end.
- [ ] Append to the synthetic model incrementally (same code path as
      `documentPatch`/row append) and repaint only the appended lines.
- [ ] Keep `last` authoritative for "stream finished"; completion must produce
      the identical model as the all-at-once path (assert in a test comparing
      both).

## 6. Watchdog and status

Files: `src/host/bootWatchdog.ts`, `src/host/ecucCustomEditorProvider.ts`

- [ ] Treat the first `parseProgress` as a liveness signal for the ready phase.
- [ ] Status bar/editor title shows "parsing 1200/8400 rows" while streaming.

## 7. Validate

- [ ] Unit: `src/test/webview/rowBatches.test.ts` (prefix install, revision
      change mid-stream, duplicate batch).
- [ ] E2E: 100 MB fixture first-row timing + no watchdog warning.
- [ ] `npm run check-types`, `npm run lint`, `npm test`.

## Rollback point

Step 5 is the visible change; steps 2-4 alone already fix "looks hung" and can
ship independently if incremental append destabilises rendering.
