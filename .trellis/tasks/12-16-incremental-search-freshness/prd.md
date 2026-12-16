# PRD — Incremental search and freshness fence

## Problem

Search asks the engine to scan every row for every query; results are cached only
in the page, keyed by query, with no relation to the document revision. After an
edit or a partial parse the page can answer from a stale cache, and the
"first query slow, repeat fast" report is a symptom of a cold, revision-blind
cache.

## Verified facts (evidence in design.md)

1. `doc.search` scans every row and every field for each query
   (`rust/arxml-core/src/search.rs:105-118,205-278`). Matching is per field;
   regex case-insensitive uses Unicode simple fold; non-regex trims; offsets are
   UTF-16 code units (`search.rs:6`).
2. Page cache `nativeFindCache` is keyed by `options|query` only and cleared on
   row patches/model rebuilds (`editorMonaco.ts:2135,2310,2474,2936,3349`).
3. `FindResult` and the `findResult` message carry matches only (`searchModel.ts`,
   `ecucCustomEditorProvider.ts:946-962`); the page cannot reject a stale answer.
4. `doc_search` scans the engine document's complete row set
   (`main.rs:1173-1184`). No engine-side revision exists; rows carry the host
   `document.version`.

## Requirements / acceptance criteria

- **One revision, host-owned.** `document.version` stays the only revision.
  `findResult` carries `revision: number` (the version the host searched); the
  page stores it with the cache entry and drops an answer whose revision is older
  than the document revision it currently shows. A `partial?: boolean` flag marks
  answers computed while rows are still streaming; a partial answer is re-asked
  once when the stream completes (reuse `refreshRevealedFind`). No new engine
  revision field.
- **Repeat query without changes costs no second scan.** The host keeps a
  revision-keyed cache of search answers per document: key = document host id +
  document version + query + options; entries are dropped when `document.version`
  changes. Second identical query is answered from the host cache (assert engine
  `doc.search` op count does not increase on the repeat).
- **Changed answer semantics preserved exactly.** A per-row ASCII-case-insensitive
  haystack (label/value/meta lowercase ASCII only; non-ASCII compared with the
  existing regex/fold path) is added as an acceleration only for the plain
  case-insensitive literal path; regex/whole-word/case-sensitive/non-ASCII queries
  keep the existing matcher. Engine search fixtures produce identical matches,
  totals and `limited` flags for both paths; offsets remain UTF-16 and field
  attribution is preserved.
- **Measured numbers in `implement.md`:** engine `doc.search` duration on the
  100 MB fixture for cold, repeat, and after a one-row edit; assert repeat is
  answered from cache (no engine op) and cold/after-edit match the recorded
  baseline within noise (no regression).
- Gates: `npm run check-types`, `npm run lint`, `npm test`, `npm run rust:test`.

## Dependency

Depends on `12-16-find-reliability` (settled-request contract) and
`12-16-progressive-first-paint` (the page's stream-complete/partial signal). If
progressive-first-paint is not landed, `partial` stays undefined and the rest is
still valid — but do not start before find-reliability.

## Out of scope

- Find/replace request bookkeeping (find-reliability).
- New search options or field coverage.
- Full-text workspace search.
