# Incremental parse — implementation report

Task: `12-16-incremental-parse-resync` (worktree `H:\workspace\vscode-arxml-scope-wt\incremental-parse-resync`, branch `fix/editor-runtime-recovery-incremental-parse-resync`).

## Scope delivered

- Added source span map (`EcucDocumentModel.spans`) populated by the scanner for package/module/container/parameter/reference identities, shifted with all model ranges, removed and re-appended on localized splices, and rebuilt on every full parse.
- Extended `Document::apply_changes` after the existing value/field fast paths with a localized structural reparse path:
  - maps the edit to the smallest strict enclosing container, else module, else package;
  - refuses boundary crossings, edits outside those nodes, malformed fragments, and size deltas over 4 MiB UTF-16;
  - scans only that element slice with original package/module/ancestor-container context via strict fragment scanners;
  - splices the nested model subtree, `path_index` entries and span map;
  - rebuilds suffix/node indexes and only the affected module row block for container/module edits (full row build for package edits), returning the contiguous row patch.
- Added additive protocol metadata on the row `Patch`: `reparse` (`local`/`full`) and optional `reparseReason`.
- Host uses localized structural patches through `documentPatch`; full fallback keeps the existing `session.rescan()` path and logs `[boot] <file> reparse: full (<reason>)` once per document. `doc.update` remains the only edit call; no `doc.resync` path added.
- Tests: Rust parity tests for container/module/package insert/delete, refusal cases (outside-node, slot-boundary, malformed-fragment, size-delta), and fixture-corpus splice-vs-full parity (rows, packages, modules/references/definitions, path index, spans); extension `ENG-07` in `engine.test.ts`; benchmark `incrementalParseBenchmark.ts`.

## Refusal / fallback list

`outside-node` (including XML header/encoding edits and top-level moves), `slot-boundary` / `cross-node` (crossing node boundaries), `malformed-fragment` (strict unmatched/unclosed tag detection), `size-delta` (> 4,194,304 UTF-16 units), `invalid-change`, `empty-edit`, `disabled` (rollback flag).

Rollback: set `LOCAL_REPARSE_ENABLED = false` in `rust/arxml-core/src/ecuc/mod.rs`; protocol additions are optional and ignored safely by older hosts.

## Measured 100 MiB gate

Command: `node src/test/benchmarks/runBenchmark.ts incrementalParse`

Fixture: `buildEcucArxml('left', { moduleCount: 46 })` — **100 MiB**, 283,222 rows.

Latest run (`status: ok`):

| Stage | Time | Ratio to full open |
|---|---:|---:|
| Full open (chunk upload + parse) | 4138 ms | — |
| Full rows delivery | 3773 ms | — |
| **Full open total** | **7911 ms** | 1.0000 |
| Single-value edit (avg 3) | 83 ms | 0.0105 |
| Localized structural edit (parameter insert, avg 3) | 1309 ms | **0.1655** |
| Refused out-of-node structural edit (full fallback) | 4410 ms | 0.5575 |

Gate: structural edit **≤ 25%** of full open — **passes** (16.55%); single-value edit 1.05% not regressed. Protocol result from localized edit: `reparse: local`, `structural: true`. Refused edit returned `reparse: full`, `reason: outside-node`.

## Checks run in worktree

- `cargo test --manifest-path rust/Cargo.toml --workspace` — pass (124 arxml-core tests, 14 arxml-engine tests, golden suites).
- `npm run engine:build` — pass; release binary staged in this worktree.
- `npm run check-types` — exit 0.
- `npm run lint` — exit 0.
- `node esbuild.js` — exit 0.
- `npm run engine:smoke` — exit 0 (`patchOk: true`, `chunkedOk: true`).
- `npm run engine:smoke`/benchmark use only this worktree; no changes made outside it.

## Risks / limits

- Package-level structural edits (adding/removing modules) splice the package subtree but rebuild all rows globally; correctness covered by parity test, benchmark gate uses container-scoped structural insert.
- Full VS Code extension suites (`npm test`) were not run per subagent instruction; existing extension suites remain compatible through undefined-`reparse` fallback logic.
- Diagnostics are derived from the model; parity tests cover the model structures feeding diagnostics rather than a separate diagnostics API.
