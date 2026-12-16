# Implement — incremental-parse

Land after `12-16-progressive-first-paint` and
`12-16-incremental-search-freshness`; assumes revision-carrying answers and
progressive rows exist.

## 1. Evidence and scope guard

- [ ] Record full-open and single-edit cost on the 100 MB fixture (engine timing
      from the boot log; `cargo bench -p arxml-core` or existing bench harness),
      separating single-value edit (already fast) from structural edit (full
      rescan today). Write numbers in this file.
- [ ] List edit shapes that must stay on the full path: encoding change, top-level
      package move, slot boundary crossing, malformed XML, size delta over bound.

## 2. Span map

Files: `rust/arxml-core/src/ecuc/scanner.rs`, `rust/arxml-core/src/ecuc/model.rs`
(and the real document model)

- [ ] Record each node/element's source range while scanning, reusing offsets the
      scanner already emits; attach to the existing node identity in the nested
      model.
- [ ] Keep the map updated after every successful full or localized parse.

## 3. Localized reparse in `apply_changes`

Files: `rust/arxml-core/src/ecuc/mod.rs`

- [ ] After `apply_value_edit`/`apply_field_edit` both miss, map the edit range to
      the innermost enclosing node span; refuse when the span is root/package,
      edit crosses it, encoding changes, or size delta exceeds the bound.
- [ ] Parse only the enclosing subtree slice with the existing scanner, splice
      into the nested model preserving untouched node ids/paths, update the
      global path/suffix index entries for that subtree, rebuild subtree rows,
      return `diff_rows`.
- [ ] On refusal, run the existing full `rescan()` and report
      `reparse: 'full'`; on success report `reparse: 'local'`.

## 4. Protocol (additive)

Files: `rust/arxml-engine/src/main.rs`, `src/host/engine/coreEngine.ts`

- [ ] Add optional `reparse` field to `doc.update` answer; do not change existing
      fields or add a new op.
- [ ] Host keeps `doc.update` for buffer edits; no `doc.resync` call path added.
- [ ] Log `reparse: 'full'` refusal reasons once per document in the boot log.

## 5. Preservation and fallback

Files: `src/host/ecucCustomEditorProvider.ts`

- [ ] Keep selection, predicted node id and copied-dirty rows across a localized
      edit; on full reparse use the existing path.

## 6. Validate

- [ ] Rust: splice-vs-full parity on fixture corpus (rows, node ids, references,
      definitions, malformed-region diagnostics); node-id stability.
- [ ] Extension: keep `rescan.test.ts`, `structureEdit.test.ts`, `planMerge.test.ts`
      green; add a localized structural-edit case.
- [ ] `npm run check-types`, `npm run lint`, `npm test`, `npm run rust:test`,
      `npm run engine:smoke`
- [ ] Re-record step 1 numbers; gate structural-edit cost ≤ 25% of full-open cost
      on the 100 MB fixture, single-value-edit cost not regressed.

## Rollback point

A flag in `apply_changes` that always refuses returns to today's full rescan;
protocol field is additive and can be ignored.
