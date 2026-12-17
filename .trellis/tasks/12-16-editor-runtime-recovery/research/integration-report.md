# Integration report — editor runtime recovery

Integration branch: `fix/editor-runtime-recovery` → `main` (draft PR target).

## Units merged

- `12-16-engine-doc-lifecycle` — idempotent engine-document release on panel/document dispose; failed/replay attribution; Reload/Restart recovery; real-engine open/close/reopen suite.
- `12-16-index-validation-liveness` — no row repaint on index notifications (selected-node `details` message); interactive/demand/background priority lanes with timeout from write; validation waits for a complete index revision/config change.
- `12-16-find-reliability` — page find lifecycle with 35 s timeout/2 s hint, one settlement per request, disposed-panel post rejection handled; unavailable-engine find answers an error.
- `12-16-workspace-scale-index` — per-file stamps, 32 MiB windowed read/load, reset-once fresh builds, persisted JSONL projection cache with stat verification and `index.upsert`, chunked 100 MB `index.load.*`.
- `12-16-progressive-first-paint` — per-frame `requestStream` callback, streaming `documentRows` batches/`parseProgress`, incremental page prefix install and watchdog progress restart, revision supersession.
- `12-16-incremental-search-freshness` — host revision-keyed find cache (partial answers not cached), stale answer drop/re-ask, plain ASCII haystack warmed after the cold answer is flushed.
- `12-16-incremental-parse-resync` — span map and localized module/container/package structural reparse with module-local row rebuild and full-reparse fallback metadata/logging.
- `12-16-demand-first-scheduling` — active file + directory siblings + related targets (cap 200) prioritized through index batches, engine lanes and validation ordering; background build idle gate; demand tooltip/status.
- `12-16-diff-semantic-parity` — engine-vs-TypeScript semantic parity suite and `semanticSkip` notice with reason and match-mode switch.

Integration review fixes on the branch: rebuild-incomplete validation deferral (`rebuildIncomplete` + finish notification), row-patch identity includes `posinset`/`setsize`/level/parent (localized patch matches full parse), legacy background lookups skip gated build frames, demand extension retries against a newer projection, test expectations for revision gating/no-repaint, proof config key corrected to `arxmlScope.ecuc.editor.largeFileMB`, and new dead-code/duplication findings cleared.

## Final gates (on integration HEAD after review fixes)

- `npm test` (pretest: engine:build, check-types, lint incl. design:lint, esbuild): **996 passing**, exit 0 (8 pending opt-in/known skips)
- `npm run engine:smoke`: pass (`searchOk`, `chunkedOk`, `textOk`, `diffOk`, `diffSearchOk`, `patchOk`, exitCode 0)
- `npm run rust:test`: pass — 124 core + 2 diff + 7 arxml-engine + 14 engine tests
- `ARXML_LARGE_DOC_PROOF=1 ARXML_LARGE_DOC_PROOF_MIB=100 npx vscode-test --grep "LARGE-DOCUMENT-PROOF" --timeout 900000`: **2 passing** (46 s), including the 100 MB chunked workspace index projection proof

## Measured evidence (synthetic fixtures)

- Workspace index: 16 × 2.25 MB fixture — full build 777.9 ms/2 windows/1 reset; no-op 55.6 ms/0 reads; one-file edit 145.9 ms/1 read; restart from cache 367.8 ms/**0 text reads**; 107 MB chunked `index.load` and `doc.index` both 289,379 elements.
- Demand scheduling: opened file indexed at 38.4 ms vs 501.4 ms baseline (position 3/16 vs 14/16); sibling positions 4/16 and 5/16 vs 15/16 and 16/16; frame-order gate 49/50 = 98% ≥ 90%; validation demand-first order asserted.
- Incremental parse: 100 MiB fixture full open total 7,911 ms; single value edit 83 ms; localized structural edit 1,309 ms = 16.55% ≤ 25% gate; refused out-of-node fallback 4,410 ms with `reparse: full`.
- Incremental search (after final warm-path fix, 107,014,362-byte fixture): cold 27.8 ms, after-edit 26.6 ms vs matcher-path baseline 25.8/25.0 ms; host repeat cache tests assert zero engine calls.
- Progressive streaming (engine boundary, same fixture): 289,379 rows over 73 chunks; first chunk 2,728 ms, complete 4,328 ms; opt-in 100 MB proof passed. Page paint time-to-first-row vs complete was not separately instrumented.
- Search freshness/liveness reporter-only numbers not captured: find host-round-trip p50/p95 on 100 MB and standalone synthetic pass/time-to-idle reporter values. Unit/host tests cover the instrumentation, timeout/cache/freshness paths and deadline counters.

## UI proofs

Selected affected preview states captured to `research/ux/` (screenshots + audit JSON):
`diff-off`, `diff-merge`, `diff-emptied-parent`, `editor`, `editor-details`, `editor-details-save`, `editor-find`, `toolbar-1400`, `toolbar-800`, `toolbar-640`.

- `diff-off`, `editor`, `editor-find` audit clean.
- `diff-merge`, `diff-emptied-parent`, `editor-details`, `editor-details-save`, `toolbar-*` report violations reproduced identically on a detached `main` baseline worktree (seeded Merge-mode mismatch and details-draft preview/audit mismatch); not introduced by these changes.

## Fallow

- Fallow verdict is not GREEN; baseline `main` already reports 99 findings (`dead-code 96 | complexity 3 | duplication 0`).
- Findings introduced by this diff: all new dead-code and 5 duplication findings fixed (unused exports/types/class member removed, chunk-upload and cache-record helpers extracted, benchmark engine boot/error helpers shared). `diff --fallow` new dead-code 0 / duplication 0 / unused types 0.
- Remaining diff-introduced findings: **49 complexity findings** (`fallow-extract` current: dead-code 94, complexity 52, duplication 0; 3 complexity and 94 dead-code baseline findings remain out of scope). Not suppressed in source or configuration; these remain as residual risk.

## Residual risks / unproven numeric items

- Progressive page-paint first-row ≤50%-of-complete gate not separately timed in-page; engine-boundary first chunk/completion ratio was 0.63, though the full 100 MB proof and streaming/revision tests pass.
- Find host round-trip p50/p95 before/after scheduler not captured; only synthetic engine search and zero-engine-op cache evidence.
- Cache is retained across extension dispose to satisfy zero-read restart (design noted delete-on-deactivate as an open question); old workspace-set cache files are not explicitly garbage-collected.
- A single huge `FileIndex` cache record restored through one `index.upsert` frame could exceed the 64 MiB frame cap for extreme single files; failed restores fall back to re-reading.
- 49 introduced complexity findings and pre-existing baseline fallow findings remain.
