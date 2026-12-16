# Design — incremental search and freshness fence

## Boundary

Search is engine-owned: `doc.search` scans `Document::rows()`. The page owns a
query cache. Today nothing carries a revision and nothing caches in the host.

## Change 1 — revision on the wire

`document.version` is the single revision source (it is already what rows,
`document` and `documentPatch` carry, `ecucCustomEditorProvider.ts:310-313`).
Do not add a `Document::revision` in Rust.

Extend types:

```ts
// src/core/searchModel.ts
export interface FindResult {
  matches: FindMatch[];
  total: number;
  limited: boolean;
  revision?: number;   // host document.version searched; set by host, not engine
  partial?: boolean;   // rows were still streaming
}
```

Host `handleFind` stamps `revision: session.document.version` and, while a row
stream is in flight (flag owned by the provider from progressive-first-paint or
today's streaming state), `partial: true`.

Page: cache entries store `{ matches, revision }`. On result, accept if
`revision >= documentModel revision` (today's `hostRevision` concept, exposed as
the page's current document revision); otherwise drop and re-ask the revealed
query. Keep `settleNativeFind` from find-reliability as the only settle path.

## Change 2 — host revision-keyed cache

In the provider (not engine), per session:

```ts
findCache: { revision: number; entries: Map<string /* query+options */, FindResult> }
```

- Key includes the session's host document id indirectly: cache lives on the
  session, invalidated when `document.version` changes.
- In `handleFind`: if entry exists for current `document.version` and exact query
  options, post it with `revision`; else call engine `doc.search`, store, post.
- Clear on dispose/close and whenever `document.version` changes.
- Cap entries (e.g. 32 per session); treat miss normally.
- This is the measured repeat-query improvement: no engine op on repeat.

## Change 3 — ASCII case-insensitive haystack (engine, optional path)

Add to the engine document a lazily built per-row ASCII-lowercased haystack
built from label/value/meta fields with back-references to field spans (so a
match maps to the same field and UTF-16 offset as today). Use it only when:

- query is plain (not regex, not whole-word, not case-sensitive),
- query is ASCII,
- row haystack is ASCII-only (non-ASCII rows fall back to the existing matcher).

Any non-ASCII query or row falls back to today's regex/matcher — the haystack is
never the semantic definition. Built on first literal query; dropped when the
document changes (simplest correct invalidation: rebuild lazily on next query
after `apply_changes`). Match results are asserted identical to the current
matcher on the existing search fixtures.

## Change 4 — re-ask on revision advance

After an edit patch or stream completion the page's document revision advances.
Call `refreshRevealedFind()` after `invalidateNativeFind()` already called from
`rebuildRows`/patch paths (keep existing invalidation) so the visible query is
re-asked against the new revision. A partial answer is re-asked once on stream
completion.

## Ordering with other children

- `find-reliability` must land first: this assumes exactly-one settlement.
- `progressive-first-paint` provides chunk-complete/partial signal; without it
  `partial` is never set.

## Rollback

Change 1 + 4 are additive protocol/page work (stale rejection). Change 2 is
provider-local cache, revert by not consulting it. Change 3 is engine-local and
can be reverted without touching semantics (fixtures assert identical results).
