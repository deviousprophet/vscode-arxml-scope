# Implement — ECUC editor: open large ARXML files without freezing the host

Branch: `perf/ecuc-large-file-open` (based on `main`).
Read first: `prd.md`, `design.md`, `research/large-file-open-analysis.md`, then
`.trellis/spec/frontend/editor-lifecycle.md`, `quality-guidelines.md`, `testing.md`,
`state-management.md`, and `.trellis/spec/guides/code-reuse-thinking-guide.md`.

Handoff note: there is no customer file in this checkout and none will be provided. Build the
reproduction from a generated fixture (step 0). Do not add binary/large fixtures to git; generate
them in the benchmark/test at runtime.

## 0. Reproduce before changing anything

- [ ] Add a generator in `src/test/benchmarks/` (extend `ecucLargeFixture.ts` or a new module)
      that can emit a *reference-dense* ECUC values document: ~2 modules, ≥70k containers,
      ≥90k parameters, ≥20k references, ≥950k lines (`buildEcucArxml` shape + references whose
      targets resolve through a large `pathIndex`).
- [ ] Record `scan`, `buildNodeIndex`, `buildRows` and `rows JSON` sizes to the task research file.
      Expected pre-fix: `buildRows` in the tens of seconds and JSON in the hundreds of MB; a
      committed assertion must fail today.
- [ ] Add the generator output to the existing benchmark run (`src/test/benchmarks/runBenchmark.ts`)
      with a threshold that encodes the acceptance target, not today's number.

## 1. D1 — suffix lookup, TypeScript

- [ ] `src/core/ecuc/nodeId.ts` (or a small new `pathLookup.ts`): build
      `Map<lastSegment, Array<{path, range}>>` once while building the node index.
- [ ] `src/core/ecuc/resolve.ts`: `resolvePath` takes the new lookup; keep the exact-then-unique-
      suffix order, keep "ambiguous → undefined".
- [ ] `src/core/ecuc/renderRows.ts`: thread the lookup through `BuildContext`; no other behaviour
      change.
- [ ] Unit tests: found / missing / ambiguous / duplicate-short-name / deep path; and one test
      that asserts unrelated paths do not affect the result and that the build runs once per
      model (call counter), not once per reference.

## 2. D1 — suffix lookup, Rust

- [ ] `rust/arxml-core/src/ecuc/model.rs`: add the same bucket structure next to `PathIndex`
      construction; `resolve_path` takes it.
- [ ] `rust/arxml-core/src/ecuc/mod.rs`: build it in `Document::rescan`, keep it on `Document`
      (not on the serialized model).
- [ ] `rust/arxml-core/src/ecuc/rows.rs`: `reference_row` uses it; `build_rows` signature gains the
      lookup (or a context struct).
- [ ] `cargo test --manifest-path rust/Cargo.toml --workspace`; add the Rust-side resolution tests
      mirroring the TS ones.

## 3. Parity gate for D1

- [ ] `src/test/parity`: compare TS rows against engine rows on the reference-dense fixture,
      including one ambiguous target and one duplicate short-name.
- [ ] `npm run parity:index` passes.

## 4. D2 — single row producer

- [ ] `src/host/ecucCustomEditorProvider.ts` `push()`: engine rows only when a session exists;
      local `buildRows` only on the fallback path (log the fallback).
- [ ] Test with a stubbed engine session: `buildRows` not called; exactly one delivery per
      revision; a failing engine falls back once.

## 5. D3 — batched delivery

- [ ] `src/webviewProtocol.ts`: `document` without `rows`; new `documentRows`
      `{ revision, seq, last, rows }`; `ROW_BATCH` constant in a shared module.
- [ ] Host: slice + `await setImmediate` between batches; abort the sequence when
      `document.version` moves; keep engine chunking untouched.
- [ ] Webview: revision-scoped row store, out-of-order `seq` buffering, selection applied after
      `last`, virtual window unchanged.
- [ ] Tests: provider emits N batches; page applies/rejects out-of-order and stale-revision
      batches; reveal works after the last batch; design/preview states still render
      (`npm run design:lint`, ux-review Preview mode if markup changed).

## 6. D4 — boot order and logs

- [ ] Set `panel.webview.html` before scanning; send header first; scan after `ready`.
- [ ] Extend the existing `[boot]` log lines with `scan`, `nodeIndex`, `rows`, `batches`.

## 7. D5 — large-document guard

- [ ] `package.json` setting `arxmlScope.ecuc.editor.largeFileMB` (default 50).
- [ ] Provider emits one `notice` above the threshold; the editor still opens.

## 8. Gates and evidence

- [ ] `npm run check-types`, `npm run lint`, `npm test`, `npm run engine:smoke`,
      `npm run rust:test`, `npm run rust:fmt`, `npm run rust:clippy`.
- [ ] `npm run benchmark` before/after numbers in `research/large-file-open-analysis.md`.
- [ ] Opt-in large-document proof (`src/test/extension/largeDocumentProof.test.ts`) still passes
      when enabled; do not make it part of the default suite.

## Review gates / rollback points

1. After step 3: measure alone. D1 is the fix for the reported hang; if it lands, the branch is
   already a usable improvement. Rollback = revert step 1–3.
2. After step 5: D2 + D3 are the payload fix. Revert as a pair (protocol); no migration.
3. Steps 6–7 are presentation and warm-up; revert independently.

## Out of scope

- Lazy row expansion (design D6) — separate task when measurements show the retained 186k-row
  store is the remaining problem.
- Any change to diff, search semantics, edit planning or the index size cap.
