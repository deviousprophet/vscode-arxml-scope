# Implement — Text features in the engine

Branch: `feat/text-features-engine`, rebased onto `main` at `ef6da79` (after the macOS drop, full CI and the index frame-chunking fix). The branch is local-only and contains only task artifacts. Task: `12-08-text-features-engine`.

Read first: `.trellis/spec/frontend/index.md`, `state-management.md`, `editor-lifecycle.md`, `testing.md`, `quality-guidelines.md`, `.trellis/spec/guides/cross-layer-thinking-guide.md`.

## 0. Setup and baseline

- [ ] `git switch -c feat/text-features-engine origin/main`
- [ ] Create `research/text-features-engine.md` with the baseline numbers from `npm run benchmark` (26 MiB `large-file-load` and `edit-latency` rows) and the current provider timings.
- [ ] Record the current behaviour corpus: run `npm test` and save the names of the passing text-feature tests (`src/test/extension/textFeatures.test.ts`, `src/test/core/arxmlFeatures.test.ts`) as the parity target.
- [ ] Run `npm run engine:build` once so the staging binary matches the branch.

## 1. Engine text document and tokens (dormant)

- [ ] Add `rust/arxml-core/src/text/mod.rs` with `TextDocument` (text, version, line offsets, UTF-16 map) and the per-URI cache; unit tests for the byte/UTF-16 map with ASCII, multi-byte, CRLF and BOM input.
- [ ] Add `rust/arxml-core/src/text/tokens.rs`, porting `refTokens`/`refTokenAt` over `EcucDocumentModel`; unit tests for declaration order and inclusive containment.
- [ ] Wire the module in `rust/arxml-core/src/lib.rs`.
- [ ] In `rust/arxml-engine/src/main.rs`, add `text.open`, `text.close` and `text.token` with the envelope used by `index.*`; return offsets as UTF-16 code units.
- [ ] In `src/host/engine/coreEngine.ts`, add `openText`, `closeText`, `textToken` to `CoreEngine`; protocol test for the command shapes.
- [ ] Extend `scripts/engine-smoke.mjs` with one `text.open` + `text.token` round trip and run `npm run engine:smoke`.
- [ ] No host provider change yet. Run `npm run check-types && npm run rust:test && npm run rust:fmt && npm run rust:clippy`.

Rollback point: this commit is inert for users; revert drops unused commands.

## 2. Symbols, links, hover in the engine

- [ ] `rust/arxml-core/src/text/symbols.rs`: port `documentSymbols`; golden test against `src/test/fixtures` fixtures.
- [ ] `rust/arxml-core/src/text/links.rs`: port the link rules over the workspace index (`definitionEntry`, `resolve_target`); tests for definition links, target links, unresolved tokens and duplicate targets.
- [ ] `rust/arxml-core/src/text/hover.rs`: port the hover markdown; golden strings for definition, parameter and reference tokens, including XML-escaped names.
- [ ] Engine commands `text.symbols`, `text.links`, `text.hover`; `CoreEngine` wrappers; protocol tests.
- [ ] `npm run rust:test`, `npm run rust:fmt`, `npm run rust:clippy`, `npm run engine:build`, `npm run engine:smoke`.

## 3. Parity suite

- [ ] Move `src/core/text/arxmlFeatures.ts` to `src/test/parity/oracleText.ts` (test-only import; no product consumer).
- [ ] Add `src/test/parity/textParity.test.ts`:
  - [ ] symbols equal for every fixture in `src/test/fixtures`;
  - [ ] token at every token start, end and midpoint;
  - [ ] links equal after resolution;
  - [ ] hover payload equal;
  - [ ] encoding cases (UTF-8, BOM, CRLF, entity, multi-byte) for offsets and ranges.
- [ ] Any intentional difference goes in `src/test/parity/intentional-differences.json` with a reason, and the test asserts only the listed differences.
- [ ] Run `npm test`; the suite must fail if either side alone changes.

## 4. Flip the host providers

- [ ] `src/host/textFeatures.ts`: replace the scanner/cache with `ensureText` + engine calls; keep the five provider methods and the existing registration in the same file.
- [ ] `provideDefinition`/`provideReferences` use `text.token` and the existing `index.*` resolution.
- [ ] Send `text.close` on `onDidCloseTextDocument`; evict the engine cache.
- [ ] Engine-unavailable path returns undefined/empty and logs once with the existing engine status.
- [ ] `src/test/extension/textFeatures.test.ts` passes unchanged; add one test that an unsaved buffer edit is reflected before save (proves `text.open` versioning).
- [ ] `npm run check-types && npm run lint && npm test`.

Rollback point: reverting this commit restores the TypeScript providers with no data change.

## 5. Delete the product text core

- [ ] Remove the dead imports and helpers from `src/host/textFeatures.ts`; keep `offsets.ts`/`xmlText.ts`/`encoding.ts` (still used by validation and diff).
- [ ] Delete `src/core/text/arxmlFeatures.ts` from the product tree (the oracle copy stays in `src/test/parity/oracleText.ts`).
- [ ] `node .agents/skills/fallow-fix/scripts/fallow-extract.mjs`; drive new findings to zero by refactoring, not suppression. The target is the `main` baseline (97 pre-existing dead-code findings, complexity 0, duplication 0).
- [ ] `npm run check-types && npm run lint && npm test`.

## 6. Spec, docs, performance record

- [ ] `.trellis/spec/frontend/editor-lifecycle.md` and `state-management.md`: record the `text.*` ownership, the UTF-16 offset contract and the one-parse-per-version cache.
- [ ] `docs/contributor/TEST_PLAN.md`: add TEXT-01..TEXT-06 rows matching the test names.
- [ ] `research/text-features-engine.md`: record `text.open`, `text.symbols`, `text.token`, `text.links`, `text.hover` timings on the 26 MiB fixture and confirm no host task above 50 ms.
- [ ] `CHANGELOG.md` `[Unreleased]`: one `Changed` entry — outline, go-to-definition, find references, links and hover are answered by the Rust engine.
- [ ] Run the full gates: `npm run check-types`, `npm run lint`, `npm test`, `npm run engine:smoke`, `npm run rust:test`, `npm run rust:fmt`, `npm run rust:clippy`, `npm run design:lint`, `npm run benchmark`.
- [ ] No webview markup or CSS change is expected; if any appears, `npm run design:lint` plus the `ux-review` preview states become required.

## 7. Release handoff

- [ ] Commit in the branch with Conventional Commits: engine primitives, parity, host flip, deletion, docs.
- [ ] Open a draft PR; CI must be green, including the Rust Core advisories gate.
- [ ] Release prep (separate turn): promote `[Unreleased]` to `v0.18.0`, tag, let `Publish Release` run.

## Acceptance commands

```bash
npm run check-types
npm run lint
npm test
npm run engine:smoke
npm run rust:test && npm run rust:fmt && npm run rust:clippy
npm run design:lint
npm run benchmark
node .agents/skills/fallow-fix/scripts/fallow-extract.mjs
```

## Stop conditions

- Parity cannot be made exact and the difference is user-visible → stop and report the cases; do not add an intentional difference without review.
- A provider cannot work without reading the whole text in the host → stop; the engine boundary is wrong.
- The deletion breaks a shared text utility → keep it and report the owner (validation/diff) instead of widening this task.
- Anything needs a new setting or a TS fallback → stop; the PRD forbids both.
