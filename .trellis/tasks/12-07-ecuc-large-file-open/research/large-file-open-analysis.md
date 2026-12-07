# Large-file open — evidence and measurements

Recorded 2026-12-07. Source: one internal ECUC values document, not shipped with this task; all
numbers below are reproducible from a generated fixture (see bottom).

## Document shape

| Property | Value |
| --- | --- |
| Size / lines | 106 MB / 958,175 |
| `ECUC-MODULE-CONFIGURATION-VALUES` | 4 (2 reached by the scanner as modules) |
| Containers (value tree) | 71,871 |
| Parameters | 91,646 |
| References | 22,343 |
| `pathIndex` entries | 71,877 |
| Containers with a `SW-SYSCOND` | 4,207 |
| Rows produced | 185,862 |
| `JSON.stringify(rows)` | 231 MB |

## Pipeline timings (TS reference implementation, Node 26, Windows)

```
read         119 ms
scan        1,360 ms
nodeIndex   1,200 ms
buildRows 148,000–183,000 ms   (3 runs)
rows JSON       231 MB
```

## CPU profile of `buildRows`

```
94.4 %  suffixMatches            src/core/ecuc/resolve.ts:30
 2.2 %  (garbage collector)
 0.5 %  add (node index)
 0.4 %  ordinal
 0.2 %  matchCandidate
```

`resolvePath` is called once per reference row
(`rust/arxml-core/src/ecuc/rows.rs` `reference_row` → `resolve_path`;
`src/core/ecuc/renderRows.ts` resolves the same targets for the TS rows). For every candidate
suffix it scans every `pathIndex` key with `endsWith`:

- TS: `src/core/ecuc/resolve.ts` `suffixMatches` / `matchCandidate` / `resolvePath`.
- Rust: `rust/arxml-core/src/ecuc/model.rs` `resolve_path` (`index.entries().iter().filter(...)`).

Cost ≈ `references × paths × depth` = 22,343 × 71,877 × depth ≈ 10^9 string comparisons. This is
the hang; parsing is only 1.4 s.

## Secondary findings (same open path)

| # | Finding | Location |
| --- | --- | --- |
| 1 | `scanEcucValues` runs before the panel HTML is assigned | `src/host/ecucCustomEditorProvider.ts` `startEditor` |
| 2 | `buildRows` runs synchronously inside `push()` on the extension host thread | same, `push` |
| 3 | Local rows are posted, then engine rows are posted for the same revision | same, `push` (engine branch) |
| 4 | One `document` message carries all rows; no batching | `src/webviewProtocol.ts` |
| 5 | Engine chunks exist (`ROWS_PER_CHUNK = 4000`) but only engine→host | `rust/arxml-engine/src/main.rs` |
| 6 | The editor has no size gate by design | `src/core/ecuc/documentSize.ts` comment |
| 7 | Committed large-file benchmark fixture is ~26 MiB and reference-sparse | `src/test/benchmarks/ecucLargeFixture.ts` |
| 8 | `arxmlScope.index.maxFileSizeMB` (default 50) skips this file for the workspace index, so it is *not* indexed on activation | `package.json` contributes |

## Why "not opening" and not just "slow"

`buildRows` is synchronous JS on the extension host: no event loop, no UI, no other extension gets
a turn for the duration. The panel HTML is set before the long build in the current code, so the
tab appears, then the whole host freezes for ~2.5 minutes — which reads as a dead editor and can
trip the webview/boot watchdog paths.

## Reproduce

```bash
# bundle the pure TS stages and time them
node node_modules/esbuild/bin/esbuild src/core/ecuc/scanner.ts src/core/ecuc/renderRows.ts \
  src/core/ecuc/nodeId.ts --bundle --platform=node --format=esm --outdir=<tmp>
node --cpu-prof <tmp>/measure.mjs <generated-fixture.arxml>
```

Fixture: generate an ECUC values tree with the shape table above, including ≥20k references that
resolve to entries in a ~70k-entry `pathIndex`, so the quadratic behaviour is present. Keep the
generator in `src/test/benchmarks/` and the generated file out of git.

## Expected after D1 (design)

`resolvePath` becomes `O(bucket)`; the 94 % hotspot disappears and the remaining cost is row
materialisation (string building, haystack, meta parts). The acceptance target is < 2 s for the
185k-row build with the reference-dense fixture on the dev machine, verified by the committed
benchmark.

## D1 implementation and measurements (2026-12-08)

Fixture: `src/test/benchmarks/ecucReferenceDenseFixture.ts`, generated at runtime (never written to
git). Defaults produce 2 modules, 73,000 containers, 103,000 parameters, 20,000 references that omit
`/SyntheticPkg` (so they resolve through a suffix), 73,003 `pathIndex` keys, 196,002 rows and 970,024
source lines.

Benchmark: `npm run benchmark -- ecucReferenceDense`. It prints one JSON record and fails when the
row build is not `< REFERENCE_DENSE_TARGET_MS` (2,000 ms), so the threshold encodes the acceptance
target rather than the current number.

| Stage | Before D1 (old `suffixMatches` scan) | After D1 (last-segment buckets) |
|---|---|---|
| `scanEcucValues` | not the reported hotspot | 663–674 ms |
| `buildRows` | **45,486 ms** | **812–844 ms** |
| rows built | 196,002 | 196,002 |

The old build spent ~56× the acceptance budget; the indexed lookup is ~56× faster and 2.4× under
the 2 s target. CPU profile shape is unchanged otherwise: the remaining time is row materialisation.

Implementation: `src/core/ecuc/resolve.ts` (`buildPathLookup` / `PathLookup`, bucket by last
segment, exact-then-longest-unique-suffix preserved) threaded once through `BuildContext` in
`renderRows.ts`; `rust/arxml-core/src/ecuc/model.rs` (`PathSuffixIndex`) built in
`Document::rescan` and used by `rows.rs::reference_row`. `src/test/core/resolve.test.ts` carries a
brute-force oracle parity test; Rust unit tests cover exact, unique suffix, ambiguous duplicate
short names and a missing last segment.

## D2/D3/D4/D5 evidence (2026-12-08)

- D2: `EcucEditorProvider.push()` now has one producer: engine rows when an engine session exists
  (TypeScript `buildRows` only on the fallback path, with a logged fallback). `editing.test.ts`
  asserts exactly one `document` delivery per push with a live engine session.
- D3: the protocol splits `document` (header/settings/revision/dirty/selection, no rows) from
  `documentRows` batches of `ROW_BATCH = 2,000`. The host yields to the event loop between batches
  and drops the rest of a sequence when `document.version` moves. The page stores batches in
  `src/webview/rowBatches.ts`; `src/test/webview/rowBatches.test.ts` covers out-of-order buffering,
  stale revisions, duplicates and the empty sequence.
- D4: `startEditor` sets `panel.webview.html` before any scan; the first scan runs lazily in
  `handleReady`'s push. Boot logs now carry `html`, `scan … index`, and `rows … batches`.
- D5: `arxmlScope.ecuc.editor.largeFileMB` (default 50, minimum 1) emits one informational notice
  above the threshold; the editor still opens and rows still arrive in batches.

Gates run: `check-types`, `lint` (includes `design:lint`), `test` (909 passing, 7 pending),
`engine:smoke`, `rust:test`, `rust:fmt`, `rust:clippy`, `benchmark`.
