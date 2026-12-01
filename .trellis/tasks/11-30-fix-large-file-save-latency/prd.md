# Speed up saving large ARXML files

> Local planning only. Do not push this task or start implementation until PR #45 is merged to
> `main`; then continue on a new branch from `main`.

## Goal

Make an edit save in a large ARXML document feel immediate, without changing the written bytes,
the edit/undo behavior, or the dirty/refusal rules.

## Observed

`H:\workspace\sample\arxml\all-cases.arxml` (~20 MiB, dominated by the generated `Gen` module)
takes noticeably long to save after an edit.

## What to measure first

Record a baseline before changing code:

- Wall time from `Ctrl+S` to the save event and the dirty marker clearing, for the full file and
  for the same edit on a small file.
- Where the time goes: host serialization, engine request/parse, engine rewrite, disk write, and
  the follow-up diff/index refresh.
- Whether the engine rewrites the whole document for a one-value change, and whether the host
  re-reads or re-diffs the whole file after saving.

Use the engine's own timing output and a small harness around the edit request; `rust-anything`
`profile` covers the TS/JS side, while the engine needs its own bench (`cargo bench` or a recorded
request replay).

## Requirements

- A single-value save on the 20 MiB sample must not scale with the whole document when it does not
  have to; the target is a measured, stated improvement, not a guess.
- Written bytes stay byte-identical to today's output for the same edit.
- Undo, dirty state, refusal surfaces, and the saved-event ordering stay unchanged.
- No new public protocol surface unless the measurement shows it is required.

## Acceptance

- A committed baseline (before) and after measurement for the same edit on the same file.
- Regression tests for the save path at the layer that changes.
- `npm run check-types`, `npm run lint`, `npm test`, `npm run engine:smoke`, `npm run rust:test`
  pass.
- No change to the file content produced by an edit, proven by a byte comparison.

## Notes

- Start from `main` after #45 lands; the color fix in #45 touches only the webview lexer.
- Likely layers: `src/host/ecucEditorProvider.ts` save path, the engine request in
  `src/host/engine/*`, and `rust/arxml-core/src/ecuc/edit.rs`.
