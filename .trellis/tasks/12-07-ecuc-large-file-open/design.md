# Design — ECUC editor: open large ARXML files without freezing the host

Related: `prd.md`, `research/large-file-open-analysis.md`.

## Boundaries

| Layer | Owns | Does not own |
| --- | --- | --- |
| `arxml-core` (Rust) | scan, node index, reference resolution, row build, row batching for the wire | VS Code, DOM, message size policy |
| `src/core/ecuc` (TS) | the same decisions as a reference implementation (parity) | host I/O |
| `arxml-engine` | protocol, streaming, document lifetime | editor presentation |
| `src/host/*` | document load, engine session, message scheduling | row shape semantics |
| `src/webview/*` | row store, virtual window, selection | timing decisions |

Rule kept: one algorithm, two implementations, one parity suite. Any behaviour change lands in
TS and Rust in the same PR with parity proof.

## D1. Reference resolution without the path scan

**Current**: `resolve_path(index, raw)` → for each candidate suffix, `ends_with` over every
`pathIndex` key. O(paths) per candidate, O(paths × depth) per reference.

**New**: a suffix lookup owned by the document, built once per scan.

```
SuffixIndex := Map<lastSegment, Array<{ path: string, range: Range }>>
lookup(candidate):
  bucket = index.get(lastSegment(candidate)); if absent -> missing
  matches = bucket where path.endsWith(candidate)      // same rule as today
  if 1 distinct range -> found;  if >1 -> ambiguous;  if 0 -> missing
```

- `endsWith` remains the correctness rule (a candidate starts with `/`, so matches are
  segment-aligned). Only the candidate set shrinks from all paths to the final-segment bucket.
- Build is O(paths); lookup is O(bucket size), which is bounded by paths sharing one short-name.
- Ambiguity semantics unchanged: more than one match resolves to nothing.
- Where it lives:
  - TS: `BuildContext` / `NodeIndex` gains the index; `buildNodeIndex(model)` builds it, so
    `resolvePath` keeps a pure signature `(index, rawPath)` by taking the new structure.
  - Rust: build in `Document::rescan` next to `build_node_index`, store on `Document`, pass a
    reference into `build_rows`. Do **not** add it to the serialized `EcucDocumentModel`: the
    model JSON is a parity artefact and must not grow a derived map.
- Tradeoff: memory grows by one pointer per path (71k here). Alternative, a full suffix map
  (candidate → range), costs ~570k entries and O(1) lookups; rejected because the bucket form has
  the same complexity class in practice and no memory cost. Revisit only if a profile says the
  bucket is hot.

**Rejected alternative**: hash-set of all suffixes. Faster lookups, more memory, more build time,
and it changes nothing observable.

## D2. One row producer per push

`EcucEditorProvider.push()` today posts `buildRows(model, …)` and then posts engine rows again.

New shape:

```
push():
  revision = document.version
  if (engineSession open)
     rows <- engine.rows(revision)          // single producer
     on failure: log, fall back once
  else
     rows <- buildRows(model, options)      // tests / engine unavailable
  deliverBatches(rows, revision)
```

- The local model is still needed for header, conditions and edit fallback; it is just no longer a
  second row source.
- `state.stale` / rescan-on-demand stays as is.
- Test contract: with a live engine session, `buildRows` is not called (spy) and exactly one
  `documentRows` sequence per revision is emitted.

## D3. Batched row delivery

Protocol change (`src/webviewProtocol.ts`), one commit for both sides:

| Message | Payload |
| --- | --- |
| `document` (existing) | header, settings, revision, dirty, selectedId — **`rows` removed** |
| `documentRows` (new) | `{ revision, seq, last, rows }`, ≤ `ROW_BATCH` rows |

- Host: slice at `ROW_BATCH = 2000` and yield to the event loop between batches
  (`await new Promise(setImmediate)`); drop the rest of a sequence when `document.version` moves.
- Page: keeps a revision-scoped store; ignores a batch for an older revision, buffers
  out-of-order `seq`, renders only the virtual window, applies `selectedId` after `last`.
- Sizes: 2000 rows ≈ 2.5 MB of JSON here instead of 231 MB. The engine's own
  `ROWS_PER_CHUNK = 4000` stays; the host may re-batch.
- Rejected alternative: compress the row JSON on the wire. Keeps the one-array shape, keeps the
  clone spike, adds a codec. Batches solve duplication and jank; compression solves neither.

## D4. Boot order and host responsiveness

1. `panel.webview.html` is set before any scan.
2. Boot sends `document` (header + empty rows) and marks the tree "loading".
3. Scan + engine open run after `ready`, in slices; boot log gains `scan`, `nodeIndex`, `rows`
   and batch counts so a slow open is diagnosable from the output channel.
4. No host task longer than ~50 ms: batching (D3) and sliced scan are the only mechanisms; no new
   worker/threads.

## D5. Large-document guard

- New setting `arxmlScope.ecuc.editor.largeFileMB` (default 50, minimum 1).
- Above it: still open, but emit one `notice` with size and the fact that rows arrive in batches,
  and set the status-bar text for the duration of the open.
- Rationale: the editor deliberately has no size gate (`src/core/ecuc/documentSize.ts`). A silent
  3-minute stall is the bug; a visible slow open is acceptable. Do not block opening.

## D6. Optional follow-up (only if D1–D5 land clean)

Lazy expansion: engine `rows` accepts a `parentId` scope, the page requests children on expand.
Requires whole-document search (`doc.search`) to remain the only search path, and copy/edit
addressing to work from ids rather than from a full row list. Out of MVP scope; keep the PR small.

## Data flow after the change

```
open uri
  -> read bytes            (host, existing)
  -> panel html            (before scan)
  -> engine open (streamed chunks, existing)
  -> engine.rows  -> host re-batches @2000 -> documentRows x N -> page store -> virtual window
  failure -> buildRows (local, single fallback) -> same batching path
```

## Compatibility and rollout

- Message shape change is internal; extension host and webview ship together. No persisted
  protocol, no migration.
- Row shape unchanged → edits, copy, find/replace, diff, conditions untouched.
- Parameter/row counts unchanged → no user-visible tree change.
- Rollback: each of D1–D5 is an independent commit. D3 is the only one touching the protocol; it
  reverts alone. D1 reverts to the old scan with no data migration.

## Risks

| Risk | Mitigation |
| --- | --- |
| Suffix bucket changes ambiguity results on duplicate paths | parity suite over the reference-dense fixture; explicit ambiguous-path unit test |
| Engine rows lag a local edit | existing revision check; fall back to local build when the revision moved or the engine errored |
| Batched delivery breaks reveal/selection | webview reducer test: select before, during and after batches; reveal after `last` |
| Memory still high in the page (185k rows retained) | measured after D1; lazy expansion is the documented next lever (D6) |
