# Implement — workspace-scale index

Order: measure → per-file stamps → windows → persisted cache → cancellation.
Each step is shippable alone; step 4 is the only one that changes restart cost.

## 1. Measure

- [ ] Record on the reporter's workspace scale (fill numbers from HANDOFF
      question 0): file count, total MB, time for a full build, time for a
      no-op build, host peak memory, engine RSS during build.
- [ ] Put the numbers in this file. They are information, not gates.

## 2. Per-file stamp and reuse

Files: `src/host/indexService.ts`
Tests: `src/test/extension/indexService.test.ts`

- [ ] Add `stamps: Map<string, FileStamp>` beside `indexedFiles`;
      `FileStamp = { mtimeMs, size, hash? }`.
- [ ] `readRebuildTexts`/`collectRebuildFiles` skip unchanged files: reuse the
      cached `FileIndex`, never read, never load.
- [ ] Deletions/renames converge: assert "dirty workspace build" == "clean build".
- [ ] Test: edit one file of N, assert exactly one read and one `loadMany` entry.

## 3. Windowed read and load

Files: `src/host/indexService.ts`

- [ ] `WINDOW_BYTES = 32 * 1024 * 1024` of text; read a window, `loadMany` it,
      publish progress, continue. No `{uri,text}[]` for the whole workspace.
- [ ] Failures inside a window mark files skipped and continue.
- [ ] Measure host peak memory before/after; record.

## 4. Persisted projection cache

Files: `src/host/indexService.ts`, `src/extension.ts` (storage URI)
Tests: `src/test/extension/indexService.test.ts`, `engineSupervisor.test.ts`

- [ ] Write `CacheFile` atomically (temp + rename) after a finished build,
      debounced; one record per line so no giant JSON is built in memory.
- [ ] On activation: restore via `index.upsert` batches, mark `unverified`,
      verify stamps in the background, re-parse only mismatches.
- [ ] On engine restart: same restore path; assert zero text reads for unchanged
      files.
- [ ] Cache key: workspace-folder-set hash; delete on deactivate.

## 5. Cancellation as resume

Files: `src/host/indexService.ts`

- [ ] `buildGeneration` checked between windows; newer build supersedes older.
- [ ] A cancelled build publishes `incomplete: true`; validation (from
      `index-validation-liveness`) must not mark that revision done.
- [ ] Test: cancel after window 1, assert window 1 files are not re-read by the
      next build.

## 6. Freshness assertions

- [ ] Lookup answers carry the revision they were built at; a watcher event for a
      file supersedes the cached entry before the next answer (`resolveTarget`,
      `referencesFor`, `definition`).
- [ ] Cross-file parity: incremental build and clean build answer the same
      definitions/references for the fixtures.

## 7. Validate

- [ ] `npm run check-types`, `npm run lint`
- [ ] `npm test` (index + validation + supervisor suites)
- [ ] `npm run engine:smoke`, `npm run rust:test`
- [ ] Manual: 100 MB file open/save with the workspace index running — still
      correct, still incremental.

## Rollback points

- Step 3 alone: memory bounded, no cache.
- Step 4 alone: restart fast, still full build on change (safe).
- Step 5 alone: no behaviour change without a caller that cancels.
