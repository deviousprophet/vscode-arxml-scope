# PRD — Editor runtime recovery, progressive/incremental engine, workspace scale

## Source report (user, 2026-12-16, v0.19.0)

1. Open a large file, close it, then open another file: the extension stops working
   until `Developer: Reload Window`.
2. Search is unreliable: the same keywords sometimes return matches and sometimes
   nothing. The first search of a query is slower than the second of the same query
   in the same session.
3. The extension may hang while validating or indexing the workspace.
4. The diff view no longer shows a real semantic diff.
5. Large file looks frozen while parsing; the schema/package rows should be visible
   first while the rest loads. Add incremental parsing and incremental search; the
   user should always get answers computed from up-to-date data.
6. Very large project workspace (many files, many SW packages). It must keep
   working; it may take longer, but it must be incremental — never repeat finished
   work.
7. Prioritize what relates to the file being opened so that file gives value
   fastest; the rest in the background when the user is idle.
8. Indexing refreshes the open editor view every time it indexes something.

## Constraints and product rules

- "Large file" = **~100 MB of ARXML** (`ARXML_LARGE_DOC_PROOF_MIB=100`). All timings
  use that size; do not shrink it for a nicer number.
- "Very large workspace" = many `*.arxml` files across many SW packages. Exact
  counts are still to be collected by the reporter (see `HANDOFF.md` question 0);
  measurements use the named synthetic workspace fixture until then, and reporter
  numbers are informational, not gating.
- Correctness first: long run time is acceptable at both scales; doing the same
  work twice is not. Gates are monotonic progress and user-visible liveness, not
  absolute latency.
- Always up to date: an answer shown to the user must state the document revision
  it was computed for; a stale answer is discarded and a newer one replaces it.
- One engine process, one row producer (engine), protocol ops additive.
- Planning-only session: no source code changed.

## Verified facts vs non-facts

The evidence table with file:line lives in `design.md` ("Verified facts") and
"Corrections" lists things the first draft of this plan claimed that the code
contradicts. Implementers must read both before trusting any child PRD.

## Task map

Nine children under this parent. Execution order and dependencies are canonical in
`HANDOFF.md`; each child states its own predecessors.

| Child | Goal |
|---|---|
| `12-16-engine-doc-lifecycle` | Dispose-during-open engine-doc leak; document-dispose close; replay-crash attribution; Retry/Restart wiring without reload instruction. |
| `12-16-find-reliability` | Every find settles once (result / error / 35 s deadline); page dedup set can never stay stuck; cold-query latency measured after the lane fix. |
| `12-16-index-validation-liveness` | No editor repaint on index notify; priority scheduler at the client boundary so interactive ops do not wait behind index batches; validation does not starve behind the index queue. |
| `12-16-diff-semantic-parity` | Decide H1 (unreported degradation) / H2 (Rust vs TS divergence) / H3 (plumbing bypass) with a recorded parity table; report degradation reason; fix only with evidence. |
| `12-16-progressive-first-paint` | Per-frame streaming from client to page, parse progress UI, rows painted before the stream ends, identical final model. |
| `12-16-incremental-search-freshness` | Revision-tagged search answers, host-side revision-keyed result cache, ASCII case-insensitive haystack with unchanged match semantics, re-ask when rows complete. |
| `12-16-incremental-parse-resync` | Extend local edit fast path to structural edits with a span map on the real model; full rescans remain the fallback and are reported. |
| `12-16-workspace-scale-index` | Per-file stamps, windowed read/load without wiping prior windows, persisted JSONL projection cache restored without text reads on restart, cancellation-as-resume, and the 100 MB open-document index path. |
| `12-16-demand-first-scheduling` | Open file + related set indexed and validated first; background (index and validation) only when idle; preemption between batches. |

## Cross-child acceptance criteria

1. A scripted run opens the 100 MB fixture, closes it, opens a second file and
   proves rows, search, index status, validation and diff answers keep working
   without a window reload. The same script fails on `main`.
2. 20 consecutive queries (hit, miss, repeat after a row change) each end in
   matches or a definitive zero; no query is permanently silent.
3. Opening a 100 MB file produces its index projection (`projectionFor`) without
   sending any request frame larger than the 64 MiB limit.
4. First and repeat search costs are recorded numbers in the child task; a
   regression is bounded against the recorded baseline, not judged by feel.
5. Validation and indexing reach idle after the last change with no repeated full
   pass for one rebuild; an index notification never reposts document rows to an
   open panel whose document text did not change.
6. A second workspace build after one file changed reads and parses one file; an
   engine restart reads no unchanged file from disk; host memory during a build is
   bounded by the window size.
7. The diff page names the reason when pairing degrades, and engine vs TypeScript
   parity fixtures agree (or the documented mismatch is fixed with a regression
   test).
8. Gates green: `npm run check-types`, `npm run lint`, `npm test`,
   `npm run engine:smoke`, `npm run rust:test`.

## Out of scope

- New user-facing features (fuzzy/multi-file search, new diff algorithms, new
  settings).
- Changing defaults `arxmlScope.index.maxFileSizeMB` / `arxmlScope.ecuc.editor.largeFileMB`
  (both 50) without a separate memory measurement decision.
- Raising `SEMANTIC_SCORE_BUDGET` without a measurement.
- Engine threading/async runtime, protocol v2, macOS support.
