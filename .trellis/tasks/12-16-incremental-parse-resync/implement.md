# Implement — incremental-parse-resync

Land after `progressive-first-paint` and `incremental-search-freshness`; it
assumes revision-carrying answers and progressive rows exist.

## 1. Evidence and scope guard

- [ ] Record full-open vs single-edit cost on the 100 MB fixture (engine timing
      from the boot log + `cargo bench -p arxml-core`).
- [ ] List the edit shapes that must stay on the full path: encoding change,
      top-level package move, malformed XML, size change above a threshold.

## 2. Span map: byte range → node

Files: `rust/arxml-core/src/ecuc/scanner.rs`, `rust/arxml-core/src/ecuc/model.rs`

- [ ] Record each node's source byte span while scanning (the scanner already
      reports offsets for rows/details; reuse it, do not add a second walk).
- [ ] Store spans in the model behind an index keyed by node id so a later edit
      can be mapped to the innermost enclosing subtree.

## 3. Range reparse

Files: `rust/arxml-core/src/ecuc/mod.rs`

- [ ] `Document::apply_range_change(range, new_text)` reparses the smallest
      enclosing subtree and splices the model, keeping untouched node ids.
- [ ] Answer a row patch for the affected rows only (reuse `diff_rows`).
- [ ] Refuse (return `None`) when the change crosses a subtree boundary, changes
      encoding, or the reparse reports an error that the old model did not have.

## 4. Protocol

Files: `rust/arxml-engine/src/main.rs`, `src/host/engine/coreEngine.ts`

- [ ] Add `doc.change` (additive): `{ docId, start, end, text }` answering either
      a patch or `{ reparse: 'full' }`.
- [ ] Host uses `doc.change` for buffer edits; keeps `doc.update` for row-only
      projections and `doc.resync` as the full fallback.
- [ ] Do not change existing ops; `doc.resync` stays valid.

## 5. Host fallback and stability

Files: `src/host/ecucCustomEditorProvider.ts`

- [ ] On `reparse: 'full'` fall back to the current resync path and log it.
- [ ] Preserve selection, predicted node id and copied-dirty rows across a range
      reparse (reuse `rememberPredictedId`/`restoreSelection`).

## 6. Validate

- [ ] Rust: splice correctness vs full parse on the fixtures (property-style
      over the corpus in `src/test/fixtures`), malformed-region diagnostics,
      node-id stability.
- [ ] Extension: `rescan.test.ts`, `structureEdit.test.ts`, `planMerge.test.ts`
      stay green; add a range-edit case.
- [ ] `npm run check-types`, `npm run lint`, `npm test`, `npm run rust:test`,
      `npm run engine:smoke`.

## Rollback point

The engine op is additive and the host fallback is the existing path: disable
`doc.change` in the host to revert behaviour without touching the parser.
