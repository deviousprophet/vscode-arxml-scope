# Design — workspace-scale index

## Boundary

```
findFiles -> stat/stamp -> windowed read -> index.loadMany (reset once per build) -> engine WorkspaceIndex
   ▲                                          │
   └─ watcher/save -> reindexFile (one file)  └─ snapshot -> validation, lookups
persisted JSONL cache (FileIndex per file) <-> index.upsert on activation/restart (no text)
```

Facts the design must respect:

- `EngineWorkspace.loadBatches` calls `loadWorkspaceMany(batch, index === 0)` and
  `loadMany` always runs `loadBatches`, so each `loadMany` call resets the engine
  workspace on its first batch (`engineWorkspace.ts:162-175`, `main.rs:645-650`).
  Use a different method or `reset: false` for later windows.
- `load(uri, text)` does not reset (`engineWorkspace.ts:91-97`).
- Host `IndexService` stores only counts/lineStarts per file (`IndexedFile`,
  `indexService.ts:31-37,789-798`), not `FileIndex`. Persisting projections needs
  the full `FileIndex` kept (or re-fetched from engine answers).
- Engine `index.upsert` exists (`main.rs:724-734`) and takes a JSON `FileIndex`
  body; `CoreEngine`/`EngineWorkspace` do not expose it yet — add a host binding
  (no new engine op).
- `EngineWorkspace.replay()` re-reads all `indexed` uris and replaces the
  workspace on a stale engine (`:179-197`). Restoring from cache must mark/bypass
  this replay so no text reads happen for restored files, and register the
  restored uris in `indexed` (or a separate restored set).
- The engine `index.load` op is one request frame body; a 100 MB text body is
  rejected by `MAX_FRAME` 64 MiB (`engineClient.ts:82,118-124`,
  `coreEngine.ts:417-419`). `doc.open` already has a chunked upload path
  (`doc.open.begin`/`chunk`/`end`, `coreEngine.ts:330-355`); `index.load` needs the
  same shape (`index.load.begin`/`chunk`/`end`) or the host must route large open
  documents via an existing chunked op.

## 1. File stamp

```ts
interface FileStamp { mtimeMs: number; size: number; hash?: string }
```

`IndexService` keeps `Map<uri, { stamp, file: FileIndex }>`. Rebuild compares
stamps; equal → reuse cached `FileIndex`, skip read and engine load. Use hash
only for a verify set (files changed while engine was down / clock-skew cases).

## 2. Windows, reset once

Replace `readRebuildTexts` + one `loadMany(all)` with:

```ts
for (const window of windows(uris, WINDOW_BYTES /* 32 MiB text */)) {
  const texts = await readWindow(window);
  await engineWorkspace.loadWindow(texts, { reset: firstWindow, /* 4 MiB batches inside */ });
  publishProgress(done += window.length, total, 'background');
}
```

- `loadWindow` loads batches of 4 MiB (`LOAD_BATCH_CHARS`), resetting the engine
  workspace only when `reset` and only on the first batch of the first window;
  later windows pass `reset: false` (or per-file `load`).
- Window read is sequential; host never holds the whole workspace text array.
- First window is queryable before later windows finish (the engine answers
  lookups between windows because background batches yield to interactive work
  from the liveness child).
- A window failure records skipped files and continues (required by "must work").

## 3. Persisted projection cache

Format JSONL (one `FileIndex` record per line; not one giant JSON):
`context.storageUri/workspace-index/<workspaceSetHash>.jsonl`; write atomically
(temp + rename) debounced after a finished build. Record layout:
`{ version: 1, uri, stamp, file: FileIndex }` per line. On load: stream parse line
by line, add a host binding `engineWorkspace.upsert(files)` implementing
`index.upsert` in batches, mark uris restored/`unverified`, then verify stamps in
the background (stat then re-read only mismatches). On engine restart, the same
restore path replaces replay: zero text reads for unchanged files. Cache key:
workspace-folder-set hash; delete on deactivate. Peak memory: the `FileIndex` map
in the engine + restored JS objects is accounted separately; document it.

## 4. Incremental rebuild

`runRebuild` plans: `added/changed` → read + parse + upsert; `removed` →
`index.remove`; `unchanged` → reuse cached `FileIndex`. `findFiles` stays O(matches)
metadata only.

## 5. Cancellation as resume

`buildGeneration` per build checked between windows; newer build supersedes
older; completed windows already upserted so stamp comparison skips them.
Cancelled build publishes `incomplete: true`.

## 6. 100 MB open-document index

Extend the chunked upload pattern to workspace index: add engine
`index.load.begin`/`index.load.chunk`/`index.load.end` (additive) OR route large
`registerOpenDocument` text through an existing chunked upload that also builds
the open-document index. Host `CoreEngine.loadWorkspace` checks
`text.byteLength > DATAGRAM_LIMIT` and uses chunks. Fallback decision if the
product accepts not indexing above the frame limit: skip with a clear status
notice (documented, never a silent "request exceeds the frame limit" skip).

Tradeoff: chunked index load adds protocol ops; the additive op mirrors existing
`doc.open` chunking and keeps `index.load` unchanged for small files.

## 7. Validation handshake

Publish once per build (from the liveness child) with
`{ files, added, changed, removed, skipped, incomplete }`; validation runs only
on the new revision and treats `incomplete: true` as not done.

## Rollback

Per step:
- windows alone bound memory (no cache);
- cache restore can be disabled at one call site and falls back to today's full
  replay;
- stamps in `runRebuild` alone give per-file rebuild incrementality;
- `index.load` chunking is additive; the old single-frame path stays for small
  text.

## Open questions for implementer

- Cache location/eviction on workspace close/deactivate.
- Multi-root: key per workspace folder set.
- `index.upsert` host binding belongs in `CoreEngine` + `EngineWorkspace` +
  supervisor passthrough; confirm shapes against `workspace_upsert` (`main.rs:724-734`).
