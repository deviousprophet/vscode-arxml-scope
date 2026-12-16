# Implement — incremental-search-freshness

Depends on the settled-request contract from `12-16-find-reliability`
(every `find` answers exactly once) — land that first.

## 1. Measure

- [ ] Record engine `doc.search` duration on the 100 MB fixture for: cold, repeat,
      after a one-row edit. Store the numbers here.

## 2. Revision on the wire

Files: `src/core/searchModel.ts`, `src/host/engine/coreEngine.ts`,
`src/host/ecucCustomEditorProvider.ts`, `src/webviewProtocol.ts`

- [ ] Add `revision: number` to `FindResult` (engine fills it from the document
      revision it searched) and to the `findResult` message.
- [ ] `handleFind` passes `message.baseRevision` and returns the revision it
      actually searched; the page stores it with the cache entry.
- [ ] Page: reject an answer whose revision is older than `documentModel.revision`.

## 3. Per-row haystack index (engine)

Files: `rust/arxml-core/src/search.rs`, `rust/arxml-core/src/ecuc/mod.rs`

- [ ] Keep a lazily built per-row lowercase haystack (label, value, meta parts)
      with the row revision; rebuild only rows whose text changed.
- [ ] `search_rows` uses the haystack for the literal case-insensitive path and
      falls back to the existing matcher for regex/whole-word.
- [ ] Invalidate per row in `Document::apply`/`update` where rows are already
      patched; no full rebuild.

## 4. Revision-keyed result cache (engine)

Files: `rust/arxml-engine/src/main.rs`

- [ ] Cache the last N (query, options, revision) → `SearchResult` answers per
      document; drop every entry when the document revision changes, except
      entries tagged with the rows they used (row-scoped invalidation).
- [ ] Cap memory; the cache is an optimisation, never a source of truth.

## 5. Freshness for partial parses

Files: `src/webview/editorMonaco.ts`, `src/host/ecucCustomEditorProvider.ts`

- [ ] When a search arrives while rows are still streaming, answer for the
      current revision and mark the result `partial: true`.
- [ ] On the next revision advance, re-ask the last revealed query once
      (reuse `refreshRevealedFind`); never leave a partial result as final.

## 6. Validate

- [ ] Rust: search fixtures produce identical results; add a
      changed-row-only-cost test using the existing bench harness.
- [ ] Webview: stale answer is rejected; partial answer is refreshed.
- [ ] `npm run check-types`, `npm run lint`, `npm test`, `npm run rust:test`.

## Rollback point

Steps 2 and 5 are protocol/UX only. Step 3-4 are the engine optimisation and can
be reverted alone without changing match semantics.
