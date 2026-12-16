# HANDOFF — editor runtime recovery + progressive/incremental engine

Planning-only session. **No source code changed.** This file plus the parent
`prd.md` / `design.md` and the 9 child task dirs is the contract for the agent
picking this up on another machine.

- Branch: `fix/editor-runtime-recovery` (off `main`; fetch it, do not work on `main`).
- Task tree root: `.trellis/tasks/12-16-editor-runtime-recovery/` (10 tasks total:
  parent + 9 children). Each child has `prd.md`, `design.md`, `implement.md` and
  curated `implement.jsonl` / `check.jsonl`. Parent has `prd.md`, `design.md`,
  `implement.md`, `HANDOFF.md`.
- Validate: `python ./.trellis/scripts/task.py validate .trellis/tasks/<dir>`

## Machine setup

```bash
npm ci                 # runs patch-package for the pinned Monaco patch
npm run engine:build   # stages the Rust engine binary; required by tests
npm run compile-tests && npm run compile
npm run check-types && npm run lint
npm run rust:test
```

- Windows x64 / Linux x64 only; macOS fails activation by design.
- `npx vscode-test` bypasses `pretest` (`compile-tests` + `compile`); always run
  `npm run compile-tests && npm run compile` first after edits.
- Large-file repro:
  `npm run compile-tests && npm run compile`
  then `ARXML_LARGE_DOC_PROOF=1 ARXML_LARGE_DOC_PROOF_MIB=100 npx vscode-test --grep "LARGE-DOCUMENT-PROOF" --timeout 900000`
  and any `--grep` run needs the same precompile. "Large" = **100 MB**.
- Full gate set per child: `npm run check-types`, `npm run lint`, `npm test`,
  `npm run engine:smoke`, `npm run rust:test`.

## What was verified vs what was not

Verified by reading the tree. **Not verified by running the extension** — no
interactive VS Code host in the planning session. `design.md` "Verified facts"
lists every claim with file:line; "Corrections to the first plan draft" lists the
wrong claims the first plan had (they were removed from child PRDs). Do not
re-introduce them:

- don't claim `failed` is terminal; `restart()` exists and `Restart Engine` calls it;
- don't claim idle exit quarantines the last-used doc; `activeUri` is restored;
- don't claim `recordFile` notifies or validation is woken N times per rebuild;
- don't claim the host calls `doc.resync`; edits go `doc.update` with existing
  local fast paths in `apply_changes`;
- don't put the priority queue in `EngineWorkspace`; it only sees `index.*` —
  put it at the `EngineClient.send` boundary;
- `requestStream` collects all chunks; per-frame streaming needs a callback;
- `loadMany` resets the engine workspace on batch 0 of every call;
- `index.load` of 100 MB exceeds the 64 MiB frame cap (`MAX_FRAME`);
- `ROW_BATCH = 2_000`.

## Execution order

```
1  engine-doc-lifecycle         P0  repro of "dead after close", dispose release, attribution, Reload/Restart wiring
2  index-validation-liveness    P0  no repaint on index notify; priority queue at EngineClient; validation not queued behind build; drain read-once
3  find-reliability             P0  settle-once + 35 s deadline; re-measure latency after 2
4  workspace-scale-index        P0  stamps, windows (reset once), persisted JSONL cache + index.upsert binding, 100 MB index chunk path
5  progressive-first-paint      P0  EngineClient per-frame callback, parseProgress, prefix install, watchdog progress
6  incremental-search-freshness P1  host revision cache, ASCII haystack, revision/partial on findResult
7  incremental-parse-resync     P1  span map on real model, localized structural edit + reparse:'full' fallback
8  demand-first-scheduling      P0  demand set + ordering in index build AND validation
9  diff-semantic-parity         P1  parity table, reason in notice; fix pairing only with evidence
```

Rules:
- 1, 3 (partly), 9 touch disjoint files and may run concurrently in worktrees.
- 2 is a predecessor of 4 and 8, and its scheduler is the measurement baseline of 3.
- 3 may land before 2; its latency re-measure needs 2.
- 4 needs 2; 4's windows/stamps are what 8 reorders.
- 5 needs none, may run in parallel with 1-4; 6 needs 3 and 5; 7 needs 5 and 6.
- 8 needs 2 and 4. Do not start before both.
- Do not start a task before its artifacts are reviewed;
  `python ./.trellis/scripts/task.py start .trellis/tasks/<dir>` is the only
  approval to edit source and flips it to `in_progress`.

## Numbers each child must record in its own `implement.md`

Every child has a "measure first" step. A number, never "feels faster":

| Child | Number / gate |
|---|---|
| engine-doc-lifecycle | `doc.close` count and `documents.size` after dispose-during-open |
| find-reliability | p50/p95 first vs repeat query on 100 MB; after-scheduler delta |
| index-validation-liveness | passes/rebuild; deferred passes; interactive frame order |
| workspace-scale-index | reads/loads per build (1 of N); text reads after restart (0); peak memory |
| progressive-first-paint | time-to-first-row vs time-to-complete; gate first-row ≤ 50% |
| incremental-search-freshness | engine search time cold/repeat/after edit; zero engine ops on repeat |
| incremental-parse-resync | full-open vs structural-edit cost; gate edit ≤ 25% |
| demand-first-scheduling | sibling parse position before/after; frame-order gate ≥ 90% |
| diff-semantic-parity | parity mismatch table (pairs, onlyEngine, onlyReference, reason) |

## Open questions

0. **Workspace scale numbers are missing.** Reporter confirmed the workspace is
   very large (many files, many SW packages) but not counts. Before
   `workspace-scale-index` measures, obtain if possible: number of `*.arxml` files,
   total MB, largest file, modules per file, single- or multi-root, excludes via
   `arxmlScope.index.exclude`. Until then use the synthetic workspace fixture
   (`buildEcucArxml` from `src/test/benchmarks/ecucLargeFixture.ts` over N files);
   reporter numbers are informational, not gating.
1. **"Large" = ~100 MB ARXML**; `ARXML_LARGE_DOC_PROOF_MIB=100`.
2. **Was "dead after close" on a workspace folder or a file opened outside one?**
   Note it in the child PRD if it only fails outside a workspace.
3. **Which diff entry point lost semantics** — compare-two-files, folder compare,
   git revision compare, or large-side diff? Parity task starts with an entry-point
   audit.
4. **`doc.search` engine timeout is 30 s** (`engineClient.ts:197,211`), so the page
   deadline is 35 s with a 2 s hint. Change only together in PRD + design + HANDOFF.
5. **Semantic budget** (250 000 scored pairs) is not raised without a measurement.

## Guardrails

- One row producer: the engine; `buildRows` is a logged fallback + test oracle.
- One engine process; protocol ops additive (`doc.update` answer field,
  `parseProgress` message, chunked index upload ops, `semanticSkip` reason).
- Fire-and-forget is acceptable only for close/abort that is idempotent and whose
  failure is harmless; every user-visible request settles.
- Every rows/search answer carries host `document.version`; no engine revision.
- Never suppress a gate, never force-push, never commit to `main`.

## Finish definition (parent)

All 9 children archived with gates green, plus one integration run: open 100 MB
fixture, close, open a second file, search, edit one value, diff a pair — no
window reload, no spinner left running, no frame-limit error, no full row repost
on index notify. Then update the spec files and commit.

## File inventory

| Area | Files |
|---|---|
Supervisor / process | `src/host/engine/engineSupervisor.ts`, `engineClient.ts`, `coreEngine.ts`, `engineWorkspace.ts` |
Provider / session | `src/host/ecucCustomEditorProvider.ts`, `src/host/bootWatchdog.ts`, `src/host/engineStatus.ts` |
Index / validation | `src/host/indexService.ts`, `src/host/validationService.ts`, `src/extension.ts` |
Diff | `src/host/diffPanel.ts`, `src/webview/diffMonaco.ts`, `src/diffProtocol.ts`, `rust/arxml-core/src/diff.rs` |
Search | `src/webview/editorMonaco.ts`, `src/core/searchModel.ts`, `src/webviewProtocol.ts`, `rust/arxml-core/src/search.rs`, `rust/arxml-engine/src/main.rs` |
Rows / parse | `src/webview/rowBatches.ts`, `src/webview/monaco/synthetic.ts`, `rust/arxml-core/src/ecuc/{mod,scanner,rows}.rs` |
Tests to extend | `src/test/extension/{engineSupervisor,indexService,validationLifecycle,largeDocumentProof,engineProcessMachine,ecucCustomEditor,openCloseReopen}`, `src/test/webview/{findBridge,rowBatches,syntheticDocument}.test.ts`, `src/test/parity/*` |
