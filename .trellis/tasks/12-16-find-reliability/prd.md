# PRD — Find request reliability and first-search latency

## Problem

The same keywords sometimes return matches and sometimes return nothing. The
first search of a query is much slower than the second search of the same query
in the same session.

## Confirmed defects in scope

1. **Dedup set leak.** `requestNativeFind` adds the query key to
   `nativeFindRequested` and removes it only in `takeNativeFindQuery`
   (`src/webview/editorMonaco.ts:2344-2360, 2455-2470`). A request whose answer
   never arrives keeps the key forever: every later search of that query returns
   the empty cache and posts no request.
2. **Host can answer never.** `handleFind` awaits `session.engineOpening` outside
   `try` (`src/host/ecucCustomEditorProvider.ts:942-952`); a rejected open is an
   unhandled rejection and no `findResult` is posted. Same shape for a
   `postMessage` rejection after the panel is disposed.
3. **No page-side deadline.** Nothing bounds a find request, so a stalled engine
   or a lost message is indistinguishable from "0 matches".
4. **Stale authoritative empty result.** `nativeFindCache` is cleared only on row
   patches/model rebuilds (`:2135, 2310, 2474, 2936, 3349`); a settled empty
   answer is never re-asked.
5. **Result application is dropped silently.** `refreshNativeFind` returns early
   when the widget state no longer matches the answered query
   (`:2406-2416`); the cache is filled, but the user sees no update for the query
   they are looking at.
6. **Cold first query.** The first query costs one engine round trip while the
   page has nothing to render, and that round trip queues behind index work in
   the single engine loop (`rust/arxml-engine/src/main.rs:195-250`; see
   `12-16-index-validation-liveness` for the scheduling fix).

## Acceptance criteria

- Every `find` posted by the page is settled exactly once: result, error or
  timeout. A test asserts `nativeFindRequested` is empty after each path, and the
  page recovers from a never-answered request.
- 20 consecutive queries in one session (hit, miss, repeat after a row change)
  each end in matches or a definitive zero; no query is permanently silent.
- A late result for a superseded query is still applied to its cache entry and
  triggers no wrong re-render (existing spec rule: generation-guarded).
- First-query latency is stated as a number in this task, measured on the large
  fixture, before and after; the regression is bounded, not merely "feels
  faster".
- Gates: `npm run check-types`, `npm run lint`, `npm test`.

## Out of scope

- New find options, multi-file search, regex rewriting.
- The engine's match semantics (`MAX_SEARCH_MATCHES`, field offsets).
- Index scheduling itself (owned by `12-16-index-validation-liveness`), except
  the priority hook this task depends on.
