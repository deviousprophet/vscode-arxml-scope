# Implement — incremental-search-freshness

Depends on `12-16-find-reliability` (settled-request contract); uses
`12-16-progressive-first-paint` for partial-row signals. Do not start before
find-reliability.

## 1. Measure

- [ ] Record engine `doc.search` duration on the 100 MB fixture for: cold,
      repeat, after a one-row edit. Store the numbers here.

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
