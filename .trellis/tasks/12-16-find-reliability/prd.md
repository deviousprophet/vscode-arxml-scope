# PRD — Find request reliability and first-search latency

## Problem

The same keywords sometimes return matches and sometimes return nothing. The
first search of a query is much slower than the second search of the same query
in the same session.

## Verified defects (evidence in design.md)

1. **Page dedup set can stay stuck.** `requestNativeFind` adds the query key to
   `nativeFindRequested` and removes it only in `takeNativeFindQuery`
   (`editorMonaco.ts:2344-2357,2460-2468`). There is no deadline and no retry, so
   if no `findResult` ever arrives for a request id the key stays forever and every
   later search for that query posts nothing and reads an empty cache.
2. **Host answers are not guaranteed.** `handleFind` awaits `session.engineOpening`
   and then returns early when `engineForFind` is undefined, relying on a
   `postFindError` that can itself reject if the panel is gone
   (`ecucCustomEditorProvider.ts:946-962`). `postFindError` is not wrapped for a
   disposed panel. The "unhandled rejection from `engineOpening`" path is rare
   (`openEngineDocument` catches open errors, `:1816-1826`); the realistic silent
   path is no target + failed `postFindError`, never settled on the page.
3. **No page-side deadline.** A stalled engine or lost message is indistinguishable
   from "0 matches" for 30 s+ (engine `doc.search` timeout is 30 s,
   `engineClient.ts:197,211`).
4. **Cold first query.** First query costs one engine round trip while the page has
   nothing to render, and that round trip queues behind index work in the single
   engine loop until the priority scheduler (`12-16-index-validation-liveness`)
   lands.

## Not a defect (do not re-implement)

- `applyNativeFindResult` already caches before the widget-state guard
  (`editorMonaco.ts:2456` before `:2411-2418`). Do not add a "cache even when the
  widget moved" step.
- `engineOpening` rejection as the common cause: `openEngineDocument` catches;
  the fix is settling every path, not only wrapping one await.

## Requirements / acceptance criteria

- Every `find` posted by the page settles exactly once: result, error or page
  deadline. Test asserts `nativeFindRequested` is empty after each path and that
  the page recovers from a never-answered request (the same query is re-posted).
- Page deadline is **35 s** (`FIND_TIMEOUT_MS = 35_000`, above the engine's 30 s
  `doc.search` timeout), with a non-blocking "still searching" hint at 2 s. One
  constant in design, implement, and HANDOFF. A timeout releases the key, keeps the
  previous cache entry cleared, and allows re-ask.
- Host answers in `finally`: refused or failed targets and a disposed panel cannot
  skip the answer; `postFindError` never rejects uncaught.
- 20 consecutive queries in one session (hit, miss, repeat after a row change)
  each end in matches or a definitive zero; no query is permanently silent.
- First-query and repeat-query p50/p95 on the 100 MB fixture are recorded in
  `implement.md` before and after the priority scheduler lands; the after-number
  must be no worse than the baseline and the repeat ≤ the first (regression gate).
- Gates: `npm run check-types`, `npm run lint`, `npm test`.

## Out of scope

- New find options, multi-file search, regex rewriting.
- Engine match semantics (`MAX_SEARCH_MATCHES`, field offsets) and the revision
  fence / host-side result cache (owned by `12-16-incremental-search-freshness`).
- Index scheduling itself (owned by `12-16-index-validation-liveness`).
