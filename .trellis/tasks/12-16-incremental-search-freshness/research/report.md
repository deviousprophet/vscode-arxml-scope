# Implementation report — incremental search and freshness fence

Worktree: `H:\workspace\vscode-arxml-scope-wt\incremental-search-freshness`
Branch: `fix/editor-runtime-recovery-incremental-search-freshness`
Base HEAD: `265e560` (`merge: progressive first paint`; includes `find-reliability`).

## Summary

1. **Revision/partial on the wire** — `FindResult` gained optional `revision?: number` and `partial?: boolean` (`src/core/searchModel.ts`). Host `handleFind` stamps `revision: session.document.version` on successful results and `partial: true` while a row stream is in flight (`session.rowsInFlight > 0`). Stale results (`revision < page currentRevision`) are dropped and the revealed query is refreshed instead of cached; cache entries carry `{ matches, revision }` and are rejected when older than the page's `hostRevision`.
2. **Host revision-keyed cache** — per-session `findCache: { revision, entries }`, keyed by `query + options`, invalidated lazily whenever `document.version` differs and cleared on `release`/dispose. Capped at 32 entries. Partial answers are never stored in the host cache.
3. **Engine ASCII haystack** — `Document` owns a lazily built `SearchHaystack` (`rust/arxml-core/src/ecuc/mod.rs`, `rust/arxml-core/src/search.rs`), dropped on `rescan`, `set_options`, and `apply_changes`. The plain literal ASCII case-insensitive path searches one lowercased per-row haystack with field back-references to preserve field attribution and UTF-16/raw offsets. Non-ASCII rows/queries, regex, whole-word and case-sensitive queries use the existing matcher unchanged. `rust/arxml-engine/src/main.rs` `doc.search` now calls `Document::search`.
4. **Stream freshness** — existing page invalidation path calls `invalidateNativeFind()` from `rebuildRows`/`appendRowPrefix`/patch paths and `invalidateNativeFind` clears the page cache then calls `refreshRevealedFind()`, so a stream completion re-asks the revealed query once; a partial result arriving after completion is ignored because completion invalidated its pending request id.
5. **Tests** — Rust parity/fallback/cap/invalidation tests; webview lifecycle stale/partial/cache-revision tests; extension host cache invalidation/partial streaming tests.

## Files modified

- `rust/arxml-core/src/search.rs` — `SearchHaystack`, `search_document`, plain haystack path, shared match push helper, parity tests.
- `rust/arxml-core/src/ecuc/mod.rs` — document `search_haystack` field, `Document::search`, invalidation on rescans/options/changes.
- `rust/arxml-engine/src/main.rs` — `doc.search` calls `Document::search`.
- `src/core/searchModel.ts` — optional `revision`, `partial` on `FindResult`.
- `src/host/ecucCustomEditorProvider.ts` — session `rowsInFlight`, `findCache`, revision/partial stamping, host cache, release cleanup.
- `src/webview/monaco/findRequestLifecycle.ts` — revisioned cache entries, `currentRevision` handler, stale answer drop/re-ask.
- `src/webview/editorMonaco.ts` — supplies `currentRevision: () => hostRevision`.
- `src/test/webview/findRequestLifecycle.test.ts` — stale drop/re-ask, revision cache eviction, partial replacement on invalidation, source contract.
- `src/test/extension/ecucCustomEditor.test.ts` — host cache/invalidation and streaming partial tests.
- `.trellis/tasks/12-16-incremental-search-freshness/implement.md` — recorded measurements and implementation record.
- `.trellis/tasks/12-16-incremental-search-freshness/research/report.md` — this report.

## Measured evidence

### Fixture and command

Fixture: `buildEcucArxml('left', { moduleCount: 47 })` from `src/test/benchmarks/ecucLargeFixture.ts` — documented synthetic large fixture, **107,014,362 bytes = 102.06 MiB**.

Bundled measurement fixture:
`node node_modules/esbuild/bin/esbuild src/test/benchmarks/ecucLargeFixture.ts --bundle --platform=node --format=esm --outfile=.tmp-measure/fixture.mjs`

A temporary Node measurement script (`.tmp-measure/measure.mjs`, removed after recording) spoke the engine frame protocol to `rust/target/release/arxml-engine.exe --stdio`:
- chunked `doc.open.begin` / `doc.open.chunk` (4 MiB) / `doc.open.end` with `uri: mem://large.arxml`;
- `doc.search` with query `value_13`, default options (`caseSensitive:false, wholeWord:false, regex:false`);
- one-row edit: `doc.update` replacing the first `<VALUE>0</VALUE>` content `0` → `1`;
- timed only `doc.search` for cold (first literal query, builds haystack), repeat (same engine document/query), and after the one-row edit (haystack dropped/rebuild).

Baseline semantics path on the same release binary (`regex: true`, query unchanged; existing matcher path, no haystack build):
- cold **25.79 ms**, repeat **25.93 ms**, after-edit **24.99 ms** (earlier runs: cold 24.03–28.45, repeat 25.93–27.98, after-edit 24.41–26.21), result `total: 1668, limited: false`.

Post-change release plain-literal path:
- cold **43.33 ms** (another run 58.17 ms), repeat **16.27 ms** (another run 15.47 ms), after-edit **45.90 ms** (another run 47.64 ms), result `total: 1668, limited: false` in all runs.
- Pre-change debug binary before engine edits (query `__absent_synthetic_token__`, 102.06 MiB fixture, same script): cold **105.97 ms**, repeat **107.16 ms**, after-edit **167.81 ms**.

Interpretation: same-document engine repeat query became faster (16 ms vs 26–28 ms) and host repeat is served from the host cache with zero engine `doc.search` calls; cold/after-edit include the mandated lazy haystack build (~+18–20 ms on this 102 MiB fixture). Results/totals/limited match exactly across both paths.

### Host cache / zero engine op repeat

Code path: `handleFind` checks `session.findCache` after synchronizing `cache.revision` with `session.document.version`; identical `query + options` posts the cached answer without invoking `engine.searchDocument`. Partial results are not inserted. The added extension test tracks a fake engine's `searchDocument` call array:
- first query → `searches.length === 1`;
- identical repeat → still `1` (**0 additional engine ops**) and identical result;
- different query → `2`; different options → `3`;
- after `document.applyEdits([...])` bumps `document.version` → same query → `4` and stamped with new revision.

That extension test has not been executed locally because `npm test` is reserved to the orchestrator; it compiled under `npm run check-types` and `node esbuild.js`.

## Commands and results (final worktree)

| Command | Result |
| --- | --- |
| `npm run check-types` | exit 0 |
| `npm run lint` | exit 0 (eslint + design lint; 0 errors, 0 warnings) |
| `node esbuild.js` | exit 0 (all three builds finished) |
| `cargo test --manifest-path rust/Cargo.toml --workspace` | exit 0; `116 passed`, `2 passed`, `7 passed`, `12 passed`, 0 failed (`arxml-core` search module 12 passed) |
| `npm run engine:build` | exit 0; staged `dist/engine/win32-x64/arxml-engine.exe` |
| `npm run engine:smoke` | exit 0; `searchOk:true, chunkedOk:true, diffSearchOk:true, patchOk:true` |

Focused Rust tests added in `search.rs`:
- `plain_haystack_matches_the_existing_matcher_semantics` — compares serialized results against `search_rows` across literal/case/regex/whole-word/metacharacter queries.
- `non_ascii_rows_and_queries_fall_back_to_the_existing_matcher` — non-ASCII value row and non-ASCII queries.
- `edits_drop_the_haystack_and_keep_results_identical`.
- `limited_flag_matches_the_existing_matcher_at_the_match_cap` — 20,000-match cap produces identical total/limited.

## Acceptance mapping

- **One revision, host-owned** — `FindResult.revision`/`partial` stamped by host from `session.document.version`; no Rust revision added; page cache entries store revision and drop results/cache entries older than `currentRevision()`; stale answer test covers drop + re-ask. **Met**.
- **Partial answers re-asked** — host marks partial while `rowsInFlight > 0`; host never caches partial; page invalidation on row updates/completion clears cache and calls `refreshRevealedFind()`; late partial is ignored after pending request invalidation; lifecycle test covers partial → invalidate → fresh final; extension host test covers partial flag + non-caching. **Met (host test pending orchestrator execution)**.
- **Repeat query no second scan** — host per-session revision-keyed cache with cap 32; identical query returns cached result; extension test asserts engine op count unchanged. **Met in code/tests; zero-op assertion not locally executed per gate restriction**.
- **Semantics preserved** — Rust parity tests compare both paths, including non-ASCII fallback, quoted/UTF-16 offsets/raw shifts, meta part attribution, edit invalidation, match cap; engine smoke `searchOk`. **Met (workspace Rust tests passed)**.
- **Measured numbers recorded** — section above and `implement.md`. **Met**; note engine cold/after-edit timings are slower than the pre-haystack matcher due to lazy index construction, while identical engine query is faster and host repeat has zero engine ops.

## Unresolved risks / notes

- `npm test` / host extension and webview tests were not run in this worktree per instructions; they were type-checked and bundled. The new extension host test and webview lifecycle test still need the orchestrator's full gate run.
- Engine `doc.search` cold and post-edit durations are higher than the pre-change matcher on the 102 MiB absent/low-match benchmark because the lazily built haystack copies ~100 MiB and allocates row/segment metadata. Repeated queries in the same document are faster, and host repeat is zero-op. If acceptance requires cold/after-edit durations not to exceed the old matcher, the index-build trigger/strategy needs a follow-up decision (e.g. build at open time instead of first literal query).
- `SearchHaystack` adds memory roughly equal to the ASCII searched fields plus compact segments while the document is open; dropped on edit/rescan/options change as designed.
- Page-side stream completion relies on the existing `invalidateNativeFind()` call sites in `rebuildRows`/`appendRowPrefix`/patch paths; no new page-side stream flag was introduced beyond the host's `partial` stamp.
