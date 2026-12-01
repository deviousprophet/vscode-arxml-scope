# Implement: incremental short-name index and row update

## 1. Baseline

- Reuse `field-bench2.cjs` semantics: fresh document, rename `Container_0` → `Container_0123`.
- Record the current 1,031 ms and patch size in `research/baseline.md`.

## 2. Index

- Add `NodeIndex::rename_subtree` and Rust tests: container with children, module, no-op.
- Verify `id_of`/`get`/`sorted` after the rename.

## 3. Rows

- Expose `rows::refresh_short_name` and the `haystack` helper it needs.
- In `apply_field_edit`, implement the incremental short-name branch and the fallback checks.
- Rust test: incremental rows equal `build_rows(&model, &options)` after the rename (same ids,
  meta, haystack, order); a duplicate short name and an identity tie use the full path.

## 4. Prove

- Bench the container rename and a module rename; record p50 and patch size in `research/after.md`.
- Stop if the container rename is not under 300 ms; report the measured floor, do not weaken the
  assertion.

## 5. Gates

```bash
cargo fmt --all
cargo test -p arxml-core
npm run engine:build
npm run check-types
npm run lint
npm test
npm run engine:smoke
```
