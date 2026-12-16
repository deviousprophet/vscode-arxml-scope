# PRD — Editor runtime recovery after large-file close and search/diff liveness

## Source report (user, 2026-12-16, v0.19.0)

1. A large file is opened, closed, then another file is opened: from then on the
   extension stops working until `Developer: Reload Window`.
2. Search is unreliable: the same keywords sometimes find matches and sometimes
   find nothing. The first search of a query is noticeably slower than the 2nd
   search for the same query in the same session.
3. The extension may hang in workspace validation or workspace indexing.
4. The diff view no longer shows a real semantic diff.

Nothing here is a feature request; every item is a **liveness/regression** claim.

## Verified mechanisms (evidence, not opinion)

| # | Claim | Evidence in tree | Status |
|---|---|---|---|
| 1 | Engine document outlives its closed editor when the panel disposes *while* `engine.openDocument` is still in flight: `session.engineDocId` is assigned after the `await`, and `panel.onDidDispose` only closes a non-`undefined` id | `src/host/ecucCustomEditorProvider.ts:1808-1832` (open), `:636-645` (dispose) | confirmed by code |
| 2 | That leaked `LiveDocument` then belongs to a disposed document; the supervisor keeps it in `documents`, replays it on every engine restart, and its `readText` closure still reads a disposed `EcucDocument` | `src/host/engine/engineSupervisor.ts:208-228, 652-700, 700-730` | confirmed by code |
| 3 | The supervisor reaches a permanent `failed` state after 5 consecutive process failures; every later request rejects with `unavailable` and only a window reload clears it | `engineSupervisor.ts:59, 104-130, 760-815`; `engineStatus.ts` | confirmed by code |
| 4 | A process exit with no request in flight quarantines `failedUri ?? activeUri`, i.e. the *last* document touched, not a culprit; all of that document's engine ids are dropped | `engineSupervisor.ts:702-730` | confirmed by code |
| 5 | `doc.close` is fire-and-forget at dispose (`void this.engine?.closeDocument(...)`) and is never awaited or cancelled | `ecucCustomEditorProvider.ts:641-643` | confirmed by code |
| 6 | The page's find dedup set `nativeFindRequested` is cleared only on the success path (`takeNativeFindQuery`); a request that is never answered leaves the key set forever, and every later search for that query returns nothing | `src/webview/editorMonaco.ts:2344-2360, 2455-2480` | confirmed by code |
| 7 | `handleFind` awaits `session.engineOpening` outside any `try`, so a rejected open is an unhandled rejection with **no** `findResult`, which is exactly the unanswered request in #6 | `ecucCustomEditorProvider.ts:942-966`, `:915-935` | confirmed by code |
| 8 | The find cache is invalidated only on row patches/model rebuilds (`invalidateNativeFind`), so a settled empty result stays authoritative | `editorMonaco.ts:2135, 2310, 2474, 2936, 3349` | confirmed by code |
| 9 | The engine is one blocking request loop: while `index.loadMany` / `doc.open` run, `doc.search`, `doc.rows` and every other request waits | `rust/arxml-engine/src/main.rs:195-250` | confirmed by code |
| 10 | Validation resubscribes to *every* index notification, and `recordFile` notifies per file, so one workspace rebuild schedules validation repeatedly; each pass then awaits `index.snapshotAsync()`, which is queued behind the rebuild in `EngineWorkspace` | `src/host/indexService.ts:452-470, 800-812`; `src/host/validationService.ts:271-330, 405-440`; `src/host/engine/engineWorkspace.ts:170-200` | confirmed by code |
| 11 | Semantic diff silently degrades above a hard scoring budget / oversized bucket: the engine falls back to name-key pairing | `rust/arxml-core/src/diff.rs:895, 1175-1224, 1314-1378, 2789-2800` | confirmed by code; user-visible impact needs a repro |
| 12 | The page shows only "N container(s) could not be paired semantically" and never the reason (budget vs fallback), so a degraded diff looks like a broken semantic diff | `src/webview/diffMonaco.ts:727-734, 751` | confirmed by code |

Not yet proven, and therefore left to a child task instead of a guessed patch:
which of #1/#3/#4 actually produces the user's "dead until reload", and whether
#11/#12 alone explain "not semantic anymore".

## Task map

Wave 1 — liveness of what exists today:

- `12-16-engine-doc-lifecycle` — #1-#5, plus a real end-to-end repro of the
  close-then-reopen report. **Root-cause owner for claim 1.**
- `12-16-find-reliability` — #6-#10 (search half) and first-query latency.
- `12-16-index-validation-liveness` — #9-#10 (index/validation half).
- `12-16-diff-semantic-parity` — #11-#12 and the parity check against the
  TypeScript reference (`src/core/diff/diffModel.ts`).

Wave 2 — progressive and incremental behaviour requested after wave 1 was
planned (source: "user opens a large file and nothing tells them parsing is in
progress"; "incremental parsing and incremental search"):

- `12-16-progressive-first-paint` — rows paint while parsing; parse progress
  message and watchdog liveness (P1+P2).
- `12-16-incremental-search-freshness` — per-row haystack, revision-keyed
  results, revision fence on every rows/search answer (P4+P5).
- `12-16-incremental-parse-resync` — range reparse and `doc.change`, full path
  as the fallback (P3).

Wave 3 — workspace scale (source: "the workspace of my project will be very large
with big number of files and configs from many SW packages"; "it must be working,
maybe it takes longer, but it should be incremental"):

- `12-16-workspace-scale-index` — per-file stamps so build #2 costs the change,
  windowed reads so host memory is bounded, persisted `FileIndex` cache so a
  restart does not re-read the world, cancellation-as-resume, progress.
- `12-16-demand-first-scheduling` — the open file and its related set go first,
  the rest of the workspace only when the user is idle, preemption between
  windows. Source: "prioritize parsing the thing related to the file being opened
  so that file gives value fastest, the rest in the background when idle".

Execution order across all waves (see `HANDOFF.md` for the full plan):

```
engine-doc-lifecycle  ─┐
find-reliability ──────┼─▶ index-validation-liveness ─┬─▶ progressive-first-paint
                       │                              └─▶ workspace-scale-index
index-validation-liveness (interactive lane) ─────────▶ find-reliability re-measure
progressive-first-paint ─────────────▶ incremental-search-freshness
progressive-first-paint + search ────▶ incremental-parse-resync
diff-semantic-parity (independent, can run in parallel at any point)
workspace-scale-index (independent of waves 2, touches indexService only)
workspace-scale-index + index-validation-liveness ──▶ demand-first-scheduling
```

Dependency notes: `find-reliability` needs `index-validation-liveness` only for
its *measurement* (the lane makes first search fast); it can land before it.
`incremental-search-freshness` needs `find-reliability`'s settled-request
contract and `progressive-first-paint`'s stream-complete signal.
`incremental-parse-resync` needs both wave-2 predecessors because it changes what
"revision" means for a row set. `workspace-scale-index` needs
`index-validation-liveness`'s single-publish-per-build contract, nothing else;
it is the only child that makes a many-file workspace cheap instead of merely
less amplified. `demand-first-scheduling` needs both `index-validation-liveness`
(lanes) and `workspace-scale-index` (windows) — it reorders their work, it does
not replace it.

## Scale target (decided by the reporter, 2026-12-16)

"Large file" means **~100 MB of ARXML**. Every child's measurement step uses that
fixture; `large fixture` in a child artifact means this one:

```bash
ARXML_LARGE_DOC_PROOF=1 ARXML_LARGE_DOC_PROOF_MIB=100 \
  npx vscode-test --grep "LARGE-DOCUMENT-PROOF" --timeout 900000
```

Consequences the implementer must keep in view at that size (all code-confirmed):

| Threshold | Value | Effect at 100 MB |
|---|---|---|
`DATAGRAM_LIMIT` / open path | 56 MiB (`coreEngine.ts:319-330`) | open goes through the **chunked** upload path (`doc.open.begin/chunk/end`), so lifecycle bugs there are in scope |
Engine document cap | 512 MiB (`main.rs:33`) | accepted, but every restart re-uploads 100 MB |
`arxmlScope.index.maxFileSizeMB` | 50 (default) | the **background** index skips it; only the open-document projection indexes it (`registerOpenDocument` bypasses the cap) |
`arxmlScope.ecuc.editor.largeFileMB` | 50 (default) | the large-file notice fires on open |
Row batching | 4000 rows (`ecucCustomEditorProvider.ts`) | the streamed-row fix is the only thing between the user and a blank panel |

Cross-file checks (definitions/references) therefore cannot see a 100 MB file from
disk at default settings. Do not "fix" that by raising the default here; if a fix
needs it, raise it as its own decision with a memory measurement.

## Workspace scale target (constraint added 2026-12-16)

The project workspace is **very large**: many files across many SW packages, not
a handful of ARXML files. Exact numbers are still to be confirmed by the reporter
(files, total MB, modules per file, single- vs multi-root); until then, treat the
existing per-file behaviour below as the scale risk list. All code-confirmed:

| Behaviour today | Where | Consequence at scale |
|---|---|---|
Discovery returns every match at once | `IndexService.collectRebuildFiles` → `vscode.workspace.findFiles('**/*.arxml')` | one array of every file in the workspace |
Host reads **all** text before loading any | `readRebuildTexts` accumulates `{uri, text}[]` | host peak memory ≈ sum of all file texts |
Every rebuild re-reads every file | `runRebuild` → `collectRebuildFiles` | no cross-build incrementality; cost is O(workspace) |
Every engine restart replays every indexed file | `EngineWorkspace.replay` → `reloadTexts` + `loadMany` | a crash costs a full workspace re-read and re-parse |
Snapshot is one JSON document | `index.snapshot`, split into ≤32 MiB frames | host holds a second full copy transiently |
Batch size, not file-parallel | `LOAD_BATCH_CHARS = 4 MiB`; `parse_files` parallel per batch | parallelism is bounded by batch composition |
Validation walks the whole snapshot | `validateWorkspaceSlices` with a budget | long passes; budget expiry must not be reported as "done" |
Index memory | `WorkspaceIndex` keeps elements/definitions per file + reverse map per generation | grows with elements, not just files |

What this changes in the plan: `12-16-index-validation-liveness` only stops the
*amplification* (notify-per-file, validation storms, head-of-line blocking). It
does **not** make a large workspace build incremental, and it does not bound
host/engine memory. That is `12-16-workspace-scale-index` — per-file stamps,
windowed reads, and a persisted projection cache so a restart does not re-read
the world.

Product rule for that child, from the reporter: **long run time is acceptable,
repeated work is not.** The gate is monotonic progress, not latency.

## Cross-child acceptance criteria

1. A scripted run opens a large fixture, closes it, opens a second fixture and
   proves that rows, search, index status and validation still answer without a
   window reload. The same script fails on `main`.
2. For 20 consecutive queries (mixed hit/no-hit, same query repeated after a row
   change) the page shows either matches or a definitive "0 matches"; no query is
   ever permanently silent.
3. First and second search of the same query differ by a bounded amount that is
   written down in the child PRD, not "feels faster".
4. Validation and indexing reach `idle` within a stated bound after the last file
   change; no repeated full passes for one rebuild.
5. The diff page reports *why* pairing degraded when it degrades, and the engine
   and TypeScript implementations agree on the semantic pairing for the parity
   fixtures.
6. At the reporter's workspace scale, a second build after one file changed
   reads and parses one file, and an engine restart reads no unchanged file from
   disk; host memory during a build is bounded by the window size. Long absolute
   run time is allowed — repeated work is not.
7. Gates stay green: `npm run check-types`, `npm run lint`, `npm test`,
   `npm run engine:smoke`, `npm run rust:test`.

## Out of scope

- New search features (fuzzy, multi-file search, regex options).
- Changing the diff visual design or the Monaco pin.
- macOS support, new engine protocol operations that are not required by a fix.
