# Design — incremental search and freshness fence

## Boundary

Search is engine-owned: `doc.search` scans `Document::rows()` (`Row { label,
value, meta, id, kind }`, `rust/arxml-core/src/ecuc/rows.rs`). The page owns only
a query cache. Nothing carries a revision, so no layer can prove freshness.

## Change 1 — revision on the wire

```ts
// searchModel.ts
export interface FindResult {
  matches: FindMatch[];
  total: number;
  limited: boolean;
  revision: number;      // NEW: document revision the scan ran on
  partial?: boolean;     // NEW: rows were still streaming (see PRD)
}
```

- Engine: `Document` keeps a `revision: u64` bumped by `apply`/`update`/`resync`;
  `doc_search` echoes it.
- Host: `handleFind` posts the engine revision; adds `partial` when the session
  reports an in-flight stream.
- Page: cache entry stores `revision`; an answer whose revision is below the
  model revision is dropped, and a `partial` answer re-asks once on the next
  revision bump.

## Change 2 — per-row haystack

```rust
struct RowHaystack { revision: u64, lower: String }   // label + value + meta, one buffer
// Document holds Vec<RowHaystack> parallel to rows
```

- Built lazily on first literal case-insensitive search; rebuilt per row when
  `update` patches that row (`diff_rows` already names changed ids).
- `search_rows` literal path: `haystack.lower.match_indices(query.to_lowercase())`,
  then map each hit to the correct field by storing per-field `(start, end)`
  offsets instead of one flat buffer (do not lose field attribution).
- Regex / whole-word / case-sensitive paths keep today's `Matcher`; the haystack
  is an optimisation, never the semantic definition.

## Change 3 — revision-keyed cache (engine)

`HashMap<(u64 /*doc*/, u64 /*revision*/, u64 /*hash of query+options*/), SearchResult>`
with LRU cap (e.g. 32 entries). A revision bump drops entries for that document.
Tradeoff: memory grows with distinct queries; cap it and treat a miss as normal.

## Change 4 — page re-ask on revision advance

`refreshRevealedFind()` already re-runs the revealed query. Call it from the
revision-advance point (`applyRowPatch`/stream completion) instead of clearing
caches blindly, so the visible query updates without user action.

## Ordering with other children

- `find-reliability` must land first: this design assumes a *settled* request
  (exactly one answer) and only adds payload fields.
- `progressive-first-paint` defines the stream completion signal used by
  `partial`; if it is not landed, `partial` stays `undefined` (still correct).

## Rollback

Change 1 is additive and independently useful (stale rejection). Changes 2-3 are
engine-local performance work and can be reverted without touching semantics —
the search fixtures assert identical results either way.
