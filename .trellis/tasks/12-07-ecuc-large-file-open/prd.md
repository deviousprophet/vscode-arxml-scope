# ECUC editor: open large ARXML files without freezing the host

## Goal

A large ECUC values document must open in the custom editor, stay responsive while its rows
arrive, and never block the extension host. The reported case is a ~100 MB / 958k-line
`ECUC-VALUES` file whose tab stayed blank and whose open froze all of VS Code for minutes.

No customer file, file name or path is available to this task. Work from the measured shape
and from generated fixtures (see `research/large-file-open-analysis.md`).

## Context

Measured on the reported document (numbers are the contract, the file is not needed):

| Property | Value |
| --- | --- |
| Size / lines | 106 MB / 958,175 |
| Modules | 2 |
| Containers | 71,871 |
| Parameters | 91,646 |
| References | 22,343 |
| `pathIndex` entries | 71,877 |
| Rows | 185,862 |
| Row JSON | 231 MB |

Measured pipeline (TypeScript reference implementation, Node 26, Windows, same machine):

| Stage | Time |
| --- | --- |
| read file | 119 ms |
| `scanEcucValues` | 1.36 s |
| `buildNodeIndex` | 1.2 s |
| `buildRows` | **148–183 s** |
| `JSON.stringify(rows)` | ~231 MB |

CPU profile of `buildRows`: **94.4 % self time in `suffixMatches`** (`src/core/ecuc/resolve.ts`),
reached once per reference row through `resolvePath`.

## Problem statements

1. **Quadratic reference resolution.** `resolvePath` scans every `pathIndex` key with
   `endsWith` for each candidate suffix of each reference target. Cost is
   `references × paths × path-depth`, i.e. 22,343 × 71,877 × depth here. The Rust engine has
   the same algorithm (`rust/arxml-core/src/ecuc/model.rs`, `resolve_path`), so the engine path
   pays the same shape with a smaller constant.
2. **Synchronous build on the host thread.** `startEditor` calls `scanEcucValues(document.text)`
   before the panel HTML is set, and `push()` calls `buildRows(...)` synchronously. The extension
   host — not just the webview — is frozen for the whole build.
3. **Duplicate work.** `push()` posts locally built rows and then, when an engine session exists,
   waits for the engine to build and post the same rows again. Two full row sets, two full
   message payloads.
4. **One unbounded message.** All 185,862 rows are posted in a single `document` message
   (231 MB after JSON). The webview's virtual scroll bounds the DOM, not the structured clone or
   the retained row store.
5. **No coverage for this shape.** The committed large-file benchmark fixture is ~26 MiB and
   reference-sparse, so the quadratic never fires. The editor has no size gate by design
   (`src/core/ecuc/documentSize.ts`), so nothing warns or degrades.

## Requirements

R1. Reference resolution must be linear-ish: resolve a reference in time independent of the
number of indexed paths. Unique-suffix semantics and "ambiguous resolves to nothing" must not
change. TS and Rust must stay behaviour-identical (parity suite).

R2. Row production must have exactly one producer per push. When a live engine session exists the
engine rows are the only rows mailed; the local `buildRows` path is a fallback for engine-less
use (unit tests, engine unavailable), never a parallel second copy.

R3. The extension host must not run any single synchronous task over ~50 ms while opening a large
document. Boot must show the panel (header + spinner) before scanning; row delivery must be
incremental.

R4. Rows must reach the webview in bounded batches. A batch's JSON stays small enough to clone
without a multi-hundred-MB spike; the page applies batches by revision and keeps selection.

R5. Add a size/latency guard for the ECUC editor: when a document exceeds a configurable
threshold, the editor still opens but reports that it is a large file (status/notice) and uses the
bounded path. Opening must degrade, not hang.

R6. Add regression proof: a committed benchmark/parity fixture whose shape includes many
references against many paths, plus an assertion on row-build time and on reference resolution
complexity. The proof must fail on the current algorithm.

R7. Optional stretch (only if R1–R6 land clean): lazy row expansion — the engine returns rows for
a parent only, the page asks for children on expand. Must keep whole-document search working
through the engine.

## Constraints

- No reference to the reported customer file, its name, or its directory in code, fixtures, tests
  or docs. Fixtures are generated.
- Follow `.trellis/spec/frontend/*`; `DESIGN.md` and the CSS guidelines apply if any webview
  markup/CSS changes.
- Row shape/protocol changes must be mirrored in `rust/arxml-core/src/ecuc/*` and the engine
  protocol, and must keep `src/test/parity` green.
- Existing behaviour to preserve: edits still patch one row, find/replace still spans the whole
  document, conditions/syscond evaluation unchanged, ids stable across sort toggles.

## Acceptance Criteria

- [ ] `resolvePath` no longer scans all paths per candidate (index built once per model); a test
      proves lookup cost does not grow with unrelated path count, and the parity suite compares
      TS and engine rows on a reference-dense fixture.
- [ ] Opening a reference-dense 180k-row fixture delivers first rows in < 5 s and completes in
      < 15 s on the dev machine, with no host-thread task > 50 ms (measured, logged, reported).
- [ ] `push()` produces one row set: engine rows when a session exists; a test asserts the local
      `buildRows` is not called on that path.
- [ ] Rows are posted in batches of bounded size; the page renders the same tree as today and
      keeps the selected node across batches.
- [ ] A large-file notice appears above the configured threshold; the editor still opens.
- [ ] `npm run check-types`, `npm run lint`, `npm test` (incl. parity), `npm run engine:smoke`,
      `npm run rust:test` pass.
- [ ] `research/large-file-open-analysis.md` is updated with post-change measurements.

## Notes

- The measurement harness used here: bundle `src/core/ecuc/{scanner,renderRows,nodeId}.ts` with
  `esbuild --bundle --platform=node --format=esm` and time `scan` → `buildNodeIndex` →
  `buildRows`; `node --cpu-prof` for the hotspot. Reproduce it in `src/test/benchmarks/`.
