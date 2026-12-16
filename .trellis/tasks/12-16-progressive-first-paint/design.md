# Design — progressive first paint

## Boundary

Three layers currently collect rows before the page sees them, and the page
installs a complete sequence only:

```
engine doc.rows --chunk(2000)--> EngineClient.collects all--> CoreEngine.flatMap--> provider arrays--> page RowBatchStore (complete only)
```

The engine writes chunk frames one per `ROWS_PER_CHUNK = 2000` rows
(`main.rs:32,558-578`). What is missing is per-frame delivery in `EngineClient`,
pass-through in `CoreEngine`/supervisor, progress messages, and prefix install in
the page.

## Change 1 — EngineClient per-frame callback

`EngineClient.send` already receives each chunk in `complete()` (`:316-330`) and
stores it in `entry.streamed`, resolving on `isLastChunk`. Add an optional
`onChunk?: (chunk: EngineChunk) => void` to the request options and call it for
every frame as it arrives (including the last, before resolve). `requestStream`
keeps its array behaviour for existing callers.

## Change 2 — rows pass-through

- `CoreEngine.documentRows(docId, options, onChunk?)`: use the callback path;
  accumulate only when no callback is supplied or when the caller wants the array
  (keep return value `EcucRow[]` for existing callers).
- `EngineSupervisor.documentRows` forwards the callback inside `withDocument`
  (keeps host-id translation and failure attribution).
- `ecucCustomEditorProvider` `push()` posts each received chunk as its own
  `documentRows` batch as it arrives (`seq` incremented, `revision`, `last` set on
  the final callback). Guard with the existing `document.version === revision`
  check; if superseded stop posting. Only post the `document` header once before
  the stream starts (or reuse the existing header message).

## Change 3 — protocol

```ts
// webviewProtocol.ts (host -> page)
| { type: 'parseProgress'; revision: number; phase: 'rows' | 'ready';
    rowsDone: number; rowsTotal?: number }
```

- One `parseProgress` per batch (no separate timer).
- `rowsTotal` comes from the engine chunk header `chunk.total` (`main.rs:565-577`
  sets it); omit only if absent.
- Update `customEditorHarness.ts` test doubles and the protocol union tests.

## Change 4 — page prefix install

Today `RowBatchStore.accept(batch): EcucRow[] | undefined` installs only at the
end, and the page renders through `applyRows → rebuildRows` which reconstructs the
whole `SyntheticDocument` (`editorMonaco.ts:2106-2135`).

Options:

A. **Keep complete-only install, just show progress + rows arrive earlier.**
   Streaming chunks reach the page; the page still builds the model when `last`
   arrives. Zero model risk; the first paint only moves by the provider buffer
   saving — it does **not** paint first rows early. Insufficient for the PRD's
   "first rows painted before last".

B. **Prefix install via incremental append.** Change `RowBatchStore.accept` to
   return newly drained contiguous prefix rows plus `complete: boolean` (change
   existing `rowBatches.test.ts` expectations deliberately). On first full chunk,
   build `buildSyntheticDocument(prefix, header)` and set the model; on subsequent
   chunks, append the new rows. `buildSyntheticDocument` needs an append mode that
   reproduces: header/schema/package lines (already placed), module gaps, comments,
   node rows, brace open/close lines, `rowLine` map updates, folding ranges (open
   braces may close later), and trailing newline rule (`synthetic.ts:388-441`).
   Because the builder is a single loop over `flattenRows`, factor it so the same
   `appendFlatItem` runs over new rows and extends `builders`/`rowLine`/`folding`
   incrementally; assert incremental vs complete equality in a webview test.
   Decorations/spans: `applyDecorations()` is recomputed from `rowLine` and lines
   (cheap for visible range or full rebuild at completion); selection/cursor anchor
   reuse `captureCursor`/`restoreCursor`.

Decision for implementation: implement **B** behind a test asserting
byte-identical model/lineMap/folding versus `applyRows` of the full set; if the
synthetic builder cannot be factored cleanly in reasonable time, fall back to a
stepwise path that installs complete `SyntheticDocument` rebuilds only when a new
batch changes visible lines — do not ship a half-approximation. The PRD gate stays
numeric (first-row ≤ 50% of complete time).

## Change 5 — progress UI and watchdog

- Page: small non-blocking progress line in the existing status/empty region when
  a stream is pending (`rowsDone/rowsTotal`), removed when `ready`/`last`.
  No new layout panel.
- `EditorMessage` handling in `editorMonaco.ts` (`message.type === 'parseProgress'`)
  updates the line only; never blocks input.
- `bootWatchdog.ts`: add `progress(): void` to the interface that restarts the
  ready timer like `scriptStarted()` does; provider calls it on the first rows or
  progress message. Existing tests use `bootPhases`; add one for progress.

## Tradeoffs

- Incremental append touches the most fragile page code (line↔row map). Mitigate
  with a strict equality test; keep step 4 as its own commit so steps 1-3 +
  progress can ship and be reverted independently.
- One `parseProgress` per `ROW_BATCH = 2000` rows is enough frequency for 100 MB.

## Rollout / rollback

1. Client callback + pass-through + progress: fixes "looks hung" without model
   changes; revertable alone.
2. Prefix install: visible improvement, separate commit; revert to complete-only
   accepts by keeping the old `accept` behaviour behind a single call-site flag.
