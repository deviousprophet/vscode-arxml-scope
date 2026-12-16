# PRD — Incremental search and freshness fence

## Problem

Search asks the engine to scan every row for every query; results are cached only
in the page, keyed by query, with no relation to the document revision. After an
edit or a partial parse the page can answer from a stale cache, and the "first
query is slow, second is fast" report is a symptom of a cold, revision-blind
cache.

## Confirmed defects in scope

1. **Full scan per query.** `doc.search` walks all rows and all field texts
   (`rust/arxml-core/src/search.rs:205-277`); nothing is precomputed per row.
2. **Query-only cache, page-local.** `nativeFindCache` is keyed by
   `options|query` (`src/webview/editorMonaco.ts:2340-2362`) and cleared only on
   row patches/model rebuilds (`:2135, 2310, 2474, 2936, 3349`). It has no
   revision, so "was this answer computed for the rows I am showing?" is
   unanswerable.
3. **No revision on search answers.** `FindResult` and the `findResult` message
   carry matches only (`src/core/searchModel.ts:29-33`;
   `ecucCustomEditorProvider.ts:955-960`); the page cannot reject a stale answer.
4. **Repeat-after-edit is a full scan.** A one-row edit invalidates nothing in
   the engine and everything in the page.

## Acceptance criteria

- Search cost after a one-row edit is proportional to the changed rows, not the
  document: measured as engine time for the same query before/after an edit on
  the large fixture, and recorded in this task.
- Repeat query with no change between them is answered from a revision-keyed
  cache in the host or engine, not by a second full scan; the measured second
  cost is stated.
- Every rows/search answer carries `revision`; the page discards an answer whose
  revision is older than the model it is displaying, and the host never returns a
  projection older than the document version it was asked about.
- A query typed while a stream is still completing is answered against the rows
  that exist at that revision and is re-asked automatically when the revision
  advances (no permanent empty result).
- Match semantics are unchanged: engine tests over the existing search fixtures
  produce identical matches, totals and `limited` flags.
- Gates: `npm run check-types`, `npm run lint`, `npm test`, `npm run rust:test`.

## Out of scope

- Find/replace request bookkeeping (owned by `12-16-find-reliability`; this task
  builds on its settled-request contract).
- New search options or field coverage.
- Full-text index over the workspace (this is per-document search).
