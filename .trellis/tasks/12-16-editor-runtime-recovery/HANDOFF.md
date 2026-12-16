# HANDOFF — editor runtime recovery + progressive/incremental engine

Planning-only session. **No source code was changed.** Everything below is the
contract for the agent picking this up on another machine.

- Branch: `fix/editor-runtime-recovery` (base `main`, commit at tip is the
  planning commit). Fetch the branch, do not work on `main`.
- Task tree root: `.trellis/tasks/12-16-editor-runtime-recovery/`
- 7 children, each with `prd.md`, `design.md`, `implement.md` and curated
  `implement.jsonl` / `check.jsonl`. All validate:
  `python ./.trellis/scripts/task.py validate .trellis/tasks/<child>`

## Machine setup

```bash
npm ci                 # runs patch-package for the pinned Monaco patch
npm run engine:build   # stages the Rust engine binary; required by tests
npm run check-types && npm run lint
npm run rust:test
```

Notes:
- Windows x64 / Linux x64 only. macOS fails activation by design.
- Optional large-file proof: `ARXML_LARGE_DOC_PROOF=1 ARXML_LARGE_DOC_PROOF_MIB=100
  npx vscode-test --grep "LARGE-DOCUMENT-PROOF" --timeout 900000` — the reported
  scale is **~100 MB** (see "Scale target" in the parent `prd.md`). At that size the
  open goes through the 56 MiB chunked upload path, the background workspace index
  skips the file at the default `maxFileSizeMB = 50`, and the large-file notice
  fires. Timeouts above need raising from the suite defaults.
- Full gate set for every child: `npm run check-types`, `npm run lint`,
  `npm test`, `npm run engine:smoke`, `npm run rust:test`.

## What was verified vs what was not

Verified by reading the tree (see the evidence table in the parent `prd.md`, all
with file:line). **Not verified by running the extension** — this session had no
interactive VS Code host. That is why
`12-16-engine-doc-lifecycle` starts with a repro task, not a patch:

> If the observed cause is not one of the five documented defects, update that
> PRD instead of patching a plausible-but-wrong path.

## Execution order

```
1  engine-doc-lifecycle         P0  root cause + repro of "dead after close"
2  index-validation-liveness   P0  interactive lane + publish-once (unblocks 3's number)
8  workspace-scale-index       P0  per-file stamps, windowed reads, persisted cache
9  demand-first-scheduling     P0  open file + related set first, rest when idle
3  find-reliability            P0  settle-once contract, then re-measure first query
4  progressive-first-paint     P0  stream rows, progress message, prefix install
5  incremental-search-freshness P1 revision fence + haystack + result cache
6  incremental-parse-resync    P1  range reparse behind full-path fallback
7  diff-semantic-parity        P1  independent; run in parallel any time
```

Rules:
- 1, 2 and 7 touch disjoint files and can run concurrently in separate worktrees.
- 8 follows 2 (it needs the single-publish-per-build contract) and can run in
  parallel with 3-7; it touches `indexService.ts` only.
- 9 needs both 2 (lanes) and 8 (windows): it reorders their work, it does not
  replace it. Do not start it earlier, or its measurement counts the wrong thing.
- 3 depends on 2 only for its latency number; it may land first.
- 5 depends on 3 (settled requests) and 4 (stream-complete signal).
- 6 depends on 4 and 5 (revision semantics for a partially built row set).

Product rule for 8, from the reporter: **long run time at 100 MB files and a very
large workspace is acceptable; doing the same work twice is not.** The gate is
monotonic progress (build #2 costs the change, restart costs nothing), not
latency.
- Do not start a task before its artifacts are reviewed;
  `python ./.trellis/scripts/task.py start .trellis/tasks/<dir>` flips it to
  `in_progress` and is the only approval to edit source.

## Numbers each child must record in its own `implement.md`

Every child has a "Measure first" step. Do not skip it and do not replace a number
with "feels faster":

| Child | Number |
|---|---|
| engine-doc-lifecycle | `doc.close` count and `documents.size` after dispose-during-open |
| find-reliability | p50/p95 first query vs repeat query on the large fixture |
| index-validation-liveness | validation passes per rebuild; time to idle after last change |
| progressive-first-paint | time-to-first-row vs time-to-complete |
| incremental-search-freshness | engine search time cold / repeat / after one-row edit |
| incremental-parse-resync | single-edit cost / full-open cost ratio |
| diff-semantic-parity | the mismatch table (pairs, onlyEngine, onlyReference, reason) |
| workspace-scale-index | reads and engine loads per build (1 changed file of N); text reads after restart (must be 0) |
| demand-first-scheduling | position of the open file's package siblings in the build order before/after (e.g. 87% → first window) |

## Known open questions (decide, then write the answer into the task)

0. **Workspace scale numbers are missing.** The reporter confirmed the workspace
   is very large (many files, many SW packages) but not how large. Before
   `12-16-index-validation-liveness` measures, obtain and record: number of
   `*.arxml` files, total MB on disk, largest single file, modules per file,
   single- or multi-root, and whether generated/vendor trees are excluded via
   `arxmlScope.index.exclude`. Without those, any "time to idle" bound is
   meaningless, and the workspace-scale deliverable below cannot be sized.
1. **"Large" is resolved: ~100 MB of ARXML.** All timings use that fixture
   (`ARXML_LARGE_DOC_PROOF_MIB=100`). Do not silently shrink it to 60 MiB for a
   nicer number; if a measurement is impossible at 100 MB, record why in the
   child task.
2. **Was the "dead after close" observed on a workspace folder or a file opened
   outside one?** The file watch path differs (`watchDocument` uses Node polling
   outside a workspace). If the repro only fails outside a workspace, say so in
   the child PRD before fixing.
3. **Which diff entry point lost semantics** — compare-two-files, folder compare,
   git revision compare, or large-side diff? The parity task starts with an
   entry-point audit for this reason.
4. **`doc.search` engine timeout is 30 s**, so the page deadline in
   `find-reliability` is fixed at 35 s with a 2 s hint. If the implementation
   changes it, update both PRD and design.
5. **Semantic budget** (250 000 scored pairs) is not to be raised as a first
   move; only with a measurement.

## Guardrails carried from the repo

- One row producer: the engine. `buildRows` in `src/core` is a logged fallback
  and the test oracle — do not add a second runtime path.
- One engine process, no second spawn, no TypeScript index/search fallback.
- Protocol ops are additive; `doc.rows`, `index.*` chunking rules stay as
  documented in `.trellis/spec/frontend/editor-lifecycle.md`.
- Fire-and-forget is only acceptable for a close/abort that is idempotent and
  whose failure is harmless; every user-visible request must settle.
- Never suppress a gate, never force-push, never commit to `main`.

## Finish definition (parent)

All 7 children archived with their gates green, plus one integration run: open the
large fixture, close it, open a second file, search, edit one value, diff a pair —
no window reload, no status-bar spinner left running. Then update
`.trellis/spec/frontend/editor-lifecycle.md` and `diff-matching.md` with whatever
this work changes, and commit.

## File inventory (where the work lands)

| Area | Files |
|---|---|
| Supervisor / process | `src/host/engine/engineSupervisor.ts`, `coreEngine.ts`, `engineWorkspace.ts` |
| Provider / session | `src/host/ecucCustomEditorProvider.ts`, `src/host/bootWatchdog.ts` |
| Index / validation | `src/host/indexService.ts`, `src/host/validationService.ts` |
| Diff | `src/host/diffPanel.ts`, `src/webview/diffMonaco.ts`, `src/diffProtocol.ts`, `rust/arxml-core/src/diff.rs` |
| Search | `src/webview/editorMonaco.ts`, `src/webview/monaco/findBridge.ts`, `src/core/searchModel.ts`, `rust/arxml-core/src/search.rs`, `rust/arxml-engine/src/main.rs` |
| Rows / parse | `src/webview/rowBatches.ts`, `rust/arxml-core/src/ecuc/{mod,scanner,rows}.rs` |
| Tests to extend | `src/test/extension/engineSupervisor.test.ts`, `indexService.test.ts`, `validationLifecycle.test.ts`, `largeDocumentProof.test.ts`, `src/test/webview/*`, `src/test/parity/*` |
