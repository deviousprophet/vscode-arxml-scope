# Implement — incremental-search-freshness

Depends on `12-16-find-reliability` (settled-request contract); uses
`12-16-progressive-first-paint` for partial-row signals. Do not start before
find-reliability.

## 1. Measure

- [x] Record engine `doc.search` duration on the 100 MB fixture for: cold,
      repeat, after a one-row edit. Store the numbers here.
      Measured with `buildEcucArxml('left', { moduleCount: 47 })` = 107,014,362 bytes (102.06 MiB),
      query `value_13`, release engine, chunked open; one-row edit `doc.update` `<VALUE>0</VALUE>` -> `<VALUE>1</VALUE>`:
      - pre-change matcher path (same release binary, `regex: true`, 1668 matches): cold 25.8 ms, repeat 25.9 ms, after-edit 25.0 ms.
      - new plain haystack path (1668 matches): cold 43.3–58.2 ms, repeat 15.5–16.3 ms, after-edit 45.9–47.6 ms.
      - pre-change debug binary before edits (absent-token query): cold 106.0 ms, repeat 107.2 ms, after-edit 167.8 ms.
      All paths returned `total: 1668, limited: false`; host repeat cache test asserts no extra engine `searchDocument` call.

## 2. Revision on the wire

Files: `src/core/searchModel.ts`, `src/host/ecucCustomEditorProvider.ts`,
`src/webview/editorMonaco.ts`
Tests: `src/test/extension/ecucCustomEditor.test.ts`,
`src/test/webview/findBridge.test.ts`

- [ ] Add optional `revision?: number` and `partial?: boolean` to `FindResult`
      (host-stamped; engine output unchanged).
- [ ] `handleFind` stamps `revision: session.document.version` and `partial` while
      a row stream is in flight.
- [ ] Page: store revision with each cache entry; drop an answer older than the
      page's current document revision; re-ask revealed query.

## 3. Host revision-keyed cache

Files: `src/host/ecucCustomEditorProvider.ts`
Tests: `src/test/extension/ecucCustomEditor.test.ts`

- [ ] Per-session `findCache` keyed by `query+options` with `revision`; cleared
      when `document.version` changes, on close/dispose; capped at 32.
- [ ] In `handleFind`, serve from cache when revision matches; count engine
      `doc.search` ops in a test and assert repeat query makes zero new ops.

## 4. ASCII case-insensitive haystack (engine)

Files: `rust/arxml-core/src/search.rs` (and document struct)
Tests: Rust search module tests + existing fixtures

- [ ] Lazily build per-row ASCII-lowercased haystack with field span offsets,
      used only for plain ASCII literal case-insensitive queries on ASCII rows.
      Fallback to existing matcher otherwise.
- [ ] Drop/rebuild haystack on document change (simplest correct invalidation).
- [ ] Tests: existing search fixtures produce identical matches/totals/`limited`
      and offsets for both paths; add a non-ASCII row/query test asserting fallback.

## 5. Re-ask on revision advance

Files: `src/webview/editorMonaco.ts`

- [ ] After row patch/stream completion invalidates cache, re-ask the revealed
      query once (`refreshRevealedFind`); never leave a partial answer as final.
- [ ] Test: partial answer refreshed after stream completes; stale answer dropped.

## 6. Validate

- [ ] Rust: search fixtures identical; `cargo test -p arxml-core`
- [ ] Webview + host tests for stale/partial/cached cases
- [ ] `npm run check-types`, `npm run lint`, `npm test`, `npm run rust:test`
- [ ] Re-record step 1 numbers and write the result here.

## Rollback point

Steps 2/5 are protocol/UX; step 3 provider cache; step 4 engine optimization.
Each reverts alone with no persisted state.

## Implementation record

### Summary

- Added `FindResult.revision?: number` / `partial?: boolean`; host `handleFind` stamps host `document.version` and `partial` while `rowsInFlight > 0`.
- Added per-session revised host cache (`findCache`, key `query+options`, cap 32, cleared on version advance/release); partial results are never cached.
- Page `FindRequestLifecycle` stores `{ matches, revision }`, drops stale answers/entries older than `currentRevision()`, refreshes revealed query to re-ask; stream completion invalidation + `refreshRevealedFind` re-asks revealed partials.
- Rust engine document owns lazily built ASCII-lowercased per-row haystack with field spans; plain ASCII case-insensitive literal path uses it; regex/whole-word/case-sensitive/non-ASCII fall back to existing matcher; invalidated on rescan/options/apply_changes.
- Added Rust parity/fallback/edit/cap tests, webview lifecycle tests, extension host cache/partial tests.

### Files

- `rust/arxml-core/src/search.rs`
- `rust/arxml-core/src/ecuc/mod.rs`
- `rust/arxml-engine/src/main.rs`
- `src/core/searchModel.ts`
- `src/host/ecucCustomEditorProvider.ts`
- `src/webview/monaco/findRequestLifecycle.ts`
- `src/webview/editorMonaco.ts`
- `src/test/extension/ecucCustomEditor.test.ts`
- `src/test/webview/findRequestLifecycle.test.ts`
- `.trellis/tasks/12-16-incremental-search-freshness/research/report.md`

### Commands and results

- `npm run check-types` — exit 0
- `npm run lint` — exit 0 (0 errors, 0 warnings)
- `node esbuild.js` — exit 0
- `cargo test --manifest-path rust/Cargo.toml --workspace` — exit 0 (116 + 2 + 7 + 12 passed, 0 failed)
- `npm run engine:build` — exit 0
- `npm run engine:smoke` — exit 0 (`searchOk:true, chunkedOk:true, diffSearchOk:true, patchOk:true`)
- Measurement fixture: `src/test/benchmarks/ecucLargeFixture.ts` `buildEcucArxml('left', { moduleCount: 47 })` = 107,014,362 bytes (102.06 MiB), bundled with esbuild and driven through `rust/target/release/arxml-engine.exe --stdio` chunked protocol; temporary `.tmp-measure` removed.

### Acceptance mapping

- One host-owned revision: `FindResult.revision`/`partial` host-stamped from `document.version`; no Rust revision field; page cache entries `{matches, revision}`; stale result/cache dropped and re-asked (lifecycle test).
- Repeat query no second scan: host cache serves identical `query+options` at same `document.version`; extension test asserts engine `searchDocument` count unchanged on repeat, increments for new query/options and after edit version change. (Host test compiled but not run locally per gate instruction.)
- Partial stream freshness: host stamps partial while rows stream and never caches partial; page invalidation on row/completion clears cache and calls `refreshRevealedFind`; lifecycle partial test and host streaming-partial test added.
- Semantics preserved: Rust parity tests compare plain haystack vs existing matcher including non-ASCII fallback, edits, and match cap `limited`; engine smoke search passes.
- Measured numbers: see section 1 above.

### Unresolved risks

- Full host/webview `npm test` not run in this worktree by instruction; orchestrator must run it. The new extension and webview tests only compiled/typechecked here.
- On the 102 MiB fixture, engine cold and after-edit timings are slower than the pre-change matcher path (43–58/46–48 ms vs 25–29/24–26 ms) because the mandated lazy haystack build copies/lowercases the searched fields; same-document repeat engine query is faster (15–16 vs 26–28 ms) and host repeat costs zero engine ops. If gates require no cold/after-edit regression, revisit build timing/trigger.
- New engine haystack retains a lowercased copy of searched fields while open; dropped on changes/rescan/options.

### Final integration measurement (orchestrator)

- The earlier 43–58 ms cold/46–48 ms after-edit numbers were from the lazy build-on-first-query version and are superseded.
- Final implementation: the cold plain query answers with the existing matcher and the engine warms the haystack only after the response is flushed. Measured on the same 107,014,362-byte fixture after the final merge: cold 27.8 ms, after-edit 26.6 ms, versus the recorded matcher-path baseline 25.8 ms / 25.0 ms (within run noise).
- Identical repeat queries are answered by the host revision cache with zero engine calls (asserted by extension tests). Direct engine repeat still includes the post-response warm wait; it is not the host-path latency.
- Full integration suite passed with 996 tests; the haystack is still dropped on edits, option changes and rescans, and the added route is covered by the Rust parity/fallback tests.
