# Implement: incremental field edits and index projection

## 1. Baseline

- Extend the engine harness to time `doc.update` for one edit of each field on `all-cases.arxml`:
  value, short name, definition ref.
- Record the current times and the watcher cost in `research/baseline.md`.

## 2. Field ranges

- Confirm the model stores ranges for short name and definition ref; add them where missing.
- Add `field_target` with value, short name, definition ref precedence.

## 3. Apply and rebuild

- `apply_field_change` replaces text, shifts ranges, mutates the model field, rebuilds the index and
  rows from the model, and diffs into a patch.
- Keep the value fast path if the rebuild is slower for a single value.
- Rust tests: each field, a root container rename with descendants, a rename with same-file
  references, a definition-ref change, and a no-op.

Validation: `cargo test -p arxml-core`, `npm run engine:smoke`.

## 4. Projection

- Add `doc.index` to `rust/arxml-engine/src/main.rs`, chunked.
- Add `indexProjection(uri)` to `EngineSupervisor`/`CoreEngine`.
- `IndexService.reindexFile` uses it for open documents with a revision guard; disk fallback.
- Tests: projection equals the disk index for the same file; a stale projection is rejected.

Validation: `npm run check-types`, `npm test`.

## 5. Integration and proof

- On save after each field edit, no `doc.open`/scan follows; the index updates from the projection.
- Host run: edit each field in the sample, measure to clean, confirm the engine pid is unchanged.
- Byte comparison per field against the full-rescan result.
- Record before/after p50 in `research/after.md`.

## 6. Gates

```bash
npm run check-types
npm run lint
npm test
npm run engine:smoke
npm run rust:test
```

Stop and report if a field misses the 300 ms target; do not weaken the acceptance.
