# Design — incremental parse (localize structural edits)

## Boundary

`arxml_core::ecuc::Document` is `text + nested EcucDocumentModel + rows +
options + suffix/path indexes` (`rust/arxml-core/src/ecuc/mod.rs:34-120`).
Local value/field edits are already incremental (`apply_changes` →
`apply_value_edit` / `apply_field_edit` → `diff_rows`). The missing piece is
mapping a structural text edit to the enclosing model subtree so a full
`rescan()` is not required.

## What exists (do not reinvent)

- `Document::apply_change(&mut self, start, end, new_text) -> Patch`
  (`mod.rs:121-123`), `apply_changes(&[(usize, usize, String)])`.
- `Document::apply_value_edit` / `apply_field_edit` local fast paths.
- `rescan()` full rebuild fallback and `diff_rows` patch answer.
- `doc.update` op (`main.rs:996-1029`) with edits in UTF-16 offsets.
- Global `PathSuffixIndex` and node index built in `Document::new`
  (`mod.rs:64-65`).

## Change 1 — span map on the real model

Record each parsed node/element's source byte (or UTF-16) range while scanning
(`ecuc/scanner.rs`), keyed by the node's identity (path/id) into the existing
`EcucDocumentModel` structure, and keep it updated after every successful parse
or localized reparse. Do not introduce a parallel flat node array. The map is
owned by `Document` beside the model.

## Change 2 — localized reparse in `apply_changes`

When `apply_value_edit` and `apply_field_edit` both fail:

1. Resolve `[start, end]` to the innermost enclosing node span using the map.
   Refuse if the span is a root/package, the edit crosses the span boundary,
   encoding changes, or size delta exceeds bound.
2. Extract the enclosing subtree's text slice and run the existing scanner over
   that slice (no new lookbehind constant: parse from the node's opening tag to
   its closing tag plus the slice boundaries; if the slice does not parse cleanly,
   refuse).
3. Splice the reparsed subtree into the nested model keeping untouched node paths
   and ids; rebuild the path/suffix index entries for that subtree (global index
   stays global — update affected entries, do not rebuild everything when
   avoidable; a measurement decides whether index update is already cheap).
4. Rebuild rows for the subtree, then `diff_rows(&previous, &rows)` as today.
5. Bump nothing in the engine (the host owns `document.version`, then sends the
   patch as it already does for `doc.update`).

On refusal: run today's full `rescan()` and mark the result as a full reparse in
the op's response (`reparse: 'full'` vs `'local'`, additive field).

## Change 3 — protocol (additive only)

Keep `doc.update` shape; add `reparse?: 'local' | 'full'` to its answer (or reuse
an existing row-patch metadata field if present). No new `doc.change` op and no
`TextEdit` type colliding with existing signatures. Host keeps `doc.update` for
all buffer edits; chunked `doc.open` upload remains for large text.

## Change 4 — host preservation

On a localized structural edit the host already applies the row patch and
selection logic; keep `rememberPredictedId`/`restoreSelection` behaviour. On
`reparse: 'full'` the host takes the existing full-patch path; log the refusal
reason once per document in the boot log.

## Open questions (real unknowns, listed here)

- Span offsets: store byte or UTF-16 so `apply_changes` offsets match; scanner
  already emits offsets for rows/details — reuse those.
- Cache invalidation scope: references/definitions derived from the model must be
  invalidated for the spliced subtree; measure whether the global suffix index
  update is linear in the subtree or the document; if document-wide, include that
  cost in the recorded ratio and state the fallback threshold.
- Property corpus: reuse `src/test/fixtures` through the existing Rust tests for
  splice-vs-full parity.

## Risk and fallback

The refusal path is the current behaviour; any doubt returns full reparse. The
fast path is never required for correctness.

## Rollback

A single feature gate in `apply_changes` (constant flag or refused always)
returns to today's full rescan without protocol changes. No persisted state.
