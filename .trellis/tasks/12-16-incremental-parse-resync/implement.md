# Implement — incremental-parse

Land after `12-16-progressive-first-paint` and
`12-16-incremental-search-freshness`; assumes revision-carrying answers and
progressive rows exist.

## 1. Evidence and scope guard

- [x] Record full-open and single-edit cost on the 100 MB fixture (engine timing
      from the boot log; `cargo bench -p arxml-core` or existing bench harness),
      separating single-value edit (already fast) from structural edit (full
      rescan today). Write numbers in this file.
- [x] List edit shapes that must stay on the full path: encoding change, top-level
      package move, slot boundary crossing, malformed XML, size delta over bound.

## 2. Span map

Files: `rust/arxml-core/src/ecuc/scanner.rs`, `rust/arxml-core/src/ecuc/model.rs`
(and the real document model)

- [x] Record each node/element's source range while scanning, reusing offsets the
      scanner already emits; attach to the existing node identity in the nested
      model.
- [x] Keep the map updated after every successful full or localized parse.

## 3. Localized reparse in `apply_changes`

Files: `rust/arxml-core/src/ecuc/mod.rs`

- [x] After `apply_value_edit`/`apply_field_edit` both miss, map the edit range to
      the innermost enclosing node span; refuse when the span is root/package,
      edit crosses it, encoding changes, or size delta exceeds the bound.
- [x] Parse only the enclosing subtree slice with the existing scanner, splice
      into the nested model preserving untouched node ids/paths, update the
      global path/suffix index entries for that subtree, rebuild subtree rows,
      return `diff_rows`.
- [x] On refusal, run the existing full `rescan()` and report
      `reparse: 'full'`; on success report `reparse: 'local'`.

## 4. Protocol (additive)

Files: `rust/arxml-engine/src/main.rs`, `src/host/engine/coreEngine.ts`

- [x] Add optional `reparse` field to `doc.update` answer; do not change existing
      fields or add a new op.
- [x] Host keeps `doc.update` for buffer edits; no `doc.resync` call path added.
- [x] Log `reparse: 'full'` refusal reasons once per document in the boot log.

## 5. Preservation and fallback

Files: `src/host/ecucCustomEditorProvider.ts`

- [x] Keep selection, predicted node id and copied-dirty rows across a localized
      edit; on full reparse use the existing path.

## 6. Validate

- [x] Rust: splice-vs-full parity on fixture corpus (rows, node ids, references,
      definitions, malformed-region diagnostics); node-id stability.
- [x] Extension: keep `rescan.test.ts`, `structureEdit.test.ts`, `planMerge.test.ts`
      green; add a localized structural-edit case.
- [x] `npm run check-types`, `npm run lint`, `npm test`, `npm run rust:test`,
      `npm run engine:smoke`
- [x] Re-record step 1 numbers; gate structural-edit cost ≤ 25% of full-open cost
      on the 100 MB fixture, single-value-edit cost not regressed.

## Rollback point

A flag in `apply_changes` that always refuses returns to today's full rescan;
protocol field is additive and can be ignored.

## Recorded evidence (implementation complete)

### Files changed

- `rust/arxml-core/src/ecuc/scanner.rs` — source span recording keyed by node/element identity into `EcucDocumentModel.spans`; strict fragment scanners `scan_local_module`, `scan_local_container`, `scan_local_package` with original package/module/ancestor context.
- `rust/arxml-core/src/ecuc/model.rs` — `SpanMap` (ranges, shift, remove/append, order-stable record), public range shift helpers, `PathIndex::splice_range` preserving first-seen order.
- `rust/arxml-core/src/ecuc/rows.rs` — `BuildContext` borrows the node index; `build_rows_for_module` rebuilds one module row block with the existing full index/suffix index.
- `rust/arxml-core/src/ecuc/mod.rs` — localized structural reparse in `apply_changes`: smallest enclosing container → module → package (equality/crossing checks), size-delta bound `4 MiB` UTF-16, strict fragment validation, nested-model/index/span splice, module-local row patch, additive `Patch.reparse` (`local`/`full`) and `reparseReason`; refusal reasons `outside-node`, `slot-boundary`, `cross-node`, `malformed-fragment`, `size-delta`, `invalid-change`, `empty-edit`, `disabled`.
- `src/host/engine/coreEngine.ts` — additive optional `EngineRowPatch.reparse` / `reparseReason`.
- `src/host/ecucCustomEditorProvider.ts` — local structural patches are applied through `documentPatch`; `reparse: 'full'` takes existing `session.rescan()` and logs `[boot] <file> reparse: full (<reason>)` once per document; `doc.update` unchanged and no `doc.resync` path added.
- `src/test/extension/engine.test.ts` — `ENG-07` localized structural edit vs fresh full parse + refused full fallback case.
- `src/test/benchmarks/incrementalParseBenchmark.ts` — reproducible ~100 MiB fixture gate benchmark.

### Refusal shapes kept on full path

- encoding / header edit and top-level move: no strict enclosing node → `outside-node`.
- edit crossing container/package boundaries or a whole-unit delete with partial sibling span: `slot-boundary` / `cross-node`.
- malformed XML fragment (strict stack match / unmatched tag check): `malformed-fragment`.
- size delta above 4 MiB UTF-16 units: `size-delta`.
- rollback: set `LOCAL_REPARSE_ENABLED = false` in `rust/arxml-core/src/ecuc/mod.rs` (every edit takes full rescan; protocol fields optional/additive).

### Commands and results

- `cargo test --manifest-path rust/Cargo.toml --workspace`: passed (arxml-core 124 tests including new local-parity/corpus tests, index_golden 2, workspace_golden 7, arxml-engine 14).
- `cargo fmt --manifest-path rust/Cargo.toml --check`: passed for changed files (`rust/arxml-engine/src/main.rs` left untouched/unrelated).
- `npm run engine:build`: release engine built and staged at `dist/engine/win32-x64/arxml-engine.exe`.
- `npm run check-types`: exit 0.
- `npm run lint`: exit 0.
- `node esbuild.js`: exit 0.
- `npm run engine:smoke`: exit 0 (`protocol:1`, `patchOk:true`, `chunkedOk:true`).
- `node src/test/benchmarks/runBenchmark.ts incrementalParse` (100 MiB synthetic fixture, `MODULE_COUNT=46`, 283,222 rows): exit 0, status `ok`.
  - Full open: open 4138 ms + rows 3773 ms = **7911 ms**.
  - Single-value edit (3-run average): **83 ms** (0.0105 of full open).
  - Localized structural edit (insert parameter inside container, 3-run average): **1309 ms** (0.1655 of full open; gate ≤ 0.25 passes with margin).
  - Refused out-of-node edit (full fallback): 4410 ms (`reparse: full`, reason `outside-node`).
  - Retained ~630 MiB during benchmark.
- Acceptance gate: **passes** (structural-edit 16.55% ≤ 25%; value edit not regressed at 1.05%).

### Unresolved risks

- Package-level structural edits that add/remove modules rebuild rows globally (correctness verified; benchmark gate exercised container-scoped structural insert).
- Diagnostics are model-derived; local splice parity tests compare rows, packages, modules/references/definitions, path index and span map against a fresh full parse across the fixture corpus.
- Host full gates (`npm test` including VS Code extension suites) were intentionally not run by this implement subagent per orchestration instructions; `rescan.test.ts`, `structureEdit.test.ts`, `planMerge.test.ts` retain old-patch fallback compatibility when `reparse` is absent.
