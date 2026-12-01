# Save latency baseline

Sample: `H:\workspace\sample\arxml\all-cases.arxml`, 20,977,156 chars (20 MiB), 2026-12-01.

Method: `doc.open`, `doc.update` and `doc.rows` driven directly through the compiled engine client
(`out/host/engine/*`) against `dist/engine/win32-x64/arxml-engine.exe`. Times are host wall clock,
one run each on a warm process.

| Operation | Time |
|---|---|
| `doc.open` (full parse) | 1751–1826 ms |
| `doc.update` value edit | 33.7–35.3 ms |
| `doc.update` structural edit | 1945–1995 ms |
| `doc.rows` for the whole document | ~611 ms, 42.5 MiB JSON, 20 frames |

## What the save path did

- The editor's engine update for a parameter value is already incremental (~35 ms).
- After the write, the `**/*.arxml` watcher fired and `IndexService` re-read and fully parsed the
  same file 250 ms later (~1.8 s), although a parameter value cannot change the index projection.

## What changed

- A non-structural patch whose changed rows are all `parameter` sets `session.indexStable`.
- On `onWillSaveTextDocument`, after the flush, that save marks the file's projection stable.
- `IndexService.schedule` consumes the mark once and skips that reindex, only when the file is
  already in the workspace index and the index is not rebuilding. The mark expires after 2 s.

## Proof

- `src/test/extension/indexService.test.ts`: a marked, indexed save performs zero reader calls; the
  next change performs one; an unindexed file ignores the mark.
- `src/test/extension/indexStability.test.ts`: parameter-only non-structural patches are stable;
  structural, reference, container and missing patches are not.
- The engine numbers above are unchanged by this fix; the avoided cost is the ~1.8 s reindex.

## Out of scope

- Structural edits still re-parse in the engine (~1.95 s) and the initial open still parses
  (~1.8 s). Both are measured here as the baseline for a later change.
