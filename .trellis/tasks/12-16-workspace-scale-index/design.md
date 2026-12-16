# Design — workspace-scale index

## Boundary

```
findFiles ─▶ read (text) ─▶ index.loadMany (text) ─▶ engine WorkspaceIndex
   ▲                                                        │
   └─ watcher / save ──▶ reindexFile (one file)              └─ snapshot ─▶ validation, lookups
```

The engine already has the two primitives this needs and they are unused by the
reload path:

- `index.upsert` takes a serialized `FileIndex` (no text) —
  `rust/arxml-engine/src/main.rs:724-734`.
- a chunk-fed XML tokenizer exists in `rust/arxml-core/src/index/stream.rs`
  ("files that do not fit comfortably in memory").

So the design is host-side orchestration plus a persistence cache; no new engine
op is required.

## 1. File stamp (single source of freshness)

```ts
interface FileStamp { mtimeMs: number; size: number; hash?: string }
// hash only when mtime/size are equal but content may differ (clock skew, touch)
```

`IndexService` keeps `Map<uri, { stamp, file }>`. A rebuild compares stamps:
identical → reuse the cached `FileIndex` and skip both read and engine load.

Wrong-stamp risk: mtime granularity on network shares. When `mtimeMs` and `size`
match, treat as unchanged unless the file is in a `verifyContent` set (files
changed while the engine was down get a hash check).

## 2. Windows, not arrays

```ts
// replace readRebuildTexts + loadMany(all)
for (const window of windows(uris, WINDOW_BYTES)) {   // WINDOW_BYTES ≈ 32 MiB text
  const texts = await readWindow(window);             // bounded
  await engineWorkspace.loadMany(texts);              // existing 4 MiB batching inside
  publishProgress(done += window.length, total);
}
```

Consequences: peak host memory ≈ `WINDOW_BYTES` + one batch, and the first files
are queryable while later windows are still parsing (the engine answers lookups
between windows because `loadMany` is a normal request).

Tradeoff: a window-level failure no longer aborts the whole build; the failed
files are recorded as skipped and the rest proceed. That is required by "must
work"; the status bar lists skipped files as today.

## 3. Persisted projection cache

```ts
// context.storageUri/workspace-index/<workspaceHash>.json
interface CacheFile { version: 1; files: Array<{ uri: string; stamp: FileStamp; file: FileIndex }> }
```

- Written after a build finishes (atomically: temp + rename), debounced.
- Size is the engine's own snapshot; write it in slices (one file per record) so a
  large workspace does not build a second giant JSON in memory.
- On activation: load cache → `index.upsert` each record in batches (no text
  read) → mark every entry `unverified` → verify stamps in the background,
  re-parsing only mismatches. Lookups answer immediately from the restored
  projection, which is exactly the "incremental, always up to date" contract:
  a stale entry is corrected by its stamp check, and the check is cheap
  (stat only) compared to a re-read.
- On engine restart: same path, no disk re-read of unchanged files.

Tradeoff: between restore and stamp verification, a lookup may answer from a
projection whose file changed while the window was closed. Mitigation: the
verification runs first for files touched by the current session and for files
that failed a hash check; the status bar shows "verifying N files" until done.
Nothing is silently wrong: the stamp check always corrects it.

## 4. Incremental rebuild

`runRebuild` becomes:

```
stamps = await statAll(discovery)          // findFiles already returns all, keep
plan:
  added    → read + parse + upsert
  changed  → read + parse + upsert
  removed  → index.remove
  unchanged→ reuse cached FileIndex (no I/O)
```

`findFiles` cost stays O(matches) but it is metadata only; the expensive part
(read + parse) becomes O(changes).

## 5. Cancellation and resume

`buildGeneration` counter; each window checks it. A newer build cancels the older
one between windows. Completed windows are already upserted, so the newer build's
stamp comparison skips them: cancellation is resume.

## 6. Validation handshake

Publish exactly once per build (from `12-16-index-validation-liveness`) with
`{ files, added, changed, removed, skipped }`; validation runs on the new
revision only. A partial (cancelled) build publishes `incomplete: true` and
validation must not mark that revision complete.

## Rollback

Each part is separable:
- window reading alone fixes memory, no cache involved;
- the persisted cache can be disabled by not loading it (one call site) and the
  system falls back to today's full replay;
- per-file incremental rebuild is the stamp comparison in `runRebuild`.

## Open questions for the implementer

- Cache location and eviction for very large workspaces (one file per workspace
  hash; delete on workspace close/deactivate).
- Whether `findFiles` excl glob should also exclude vendor trees by default — do
  not change ISF defaults here; reuse `arxmlScope.index.exclude`.
- Multi-root: key the cache per workspace folder set, not per folder.
