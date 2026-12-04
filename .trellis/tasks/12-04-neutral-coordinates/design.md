# Design: neutral UTF-8 coordinates

## Decision

`arxml-core` uses **UTF-8 byte offsets** for every range and line start. UTF-16 is a
VS Code adapter detail.

```text
core/engine : UTF-8 byte offsets
protocol    : UTF-8 byte offsets, capability { coordinates: "utf8" }
VS Code     : converts to UTF-16 once per document projection
```

## Core changes

- Change `Range { start, end }` semantics and the `lineStarts` arrays from UTF-16
  code units to UTF-8 bytes.
- Parser, index, diff, search, copy and diagnostics all emit byte offsets.
- Add a `TextCoordinates` helper that converts a byte offset to a line/column pair
  using the byte line starts; this is host-neutral.
- Golden fixtures store byte offsets.

## Protocol

- Add a capability `coordinates: "utf8"`.
- Bump the protocol version; a host that requires UTF-16 rejects the engine with a
  clear error instead of silently misplacing ranges.

## VS Code adapter

- Add one `Utf16Projection` module in `src/host` that receives the document text
  and converts byte ranges to UTF-16 for rows, diagnostics, hovers, links and
  diff cells.
- Convert in one pass per document projection: walk the text once, record byte
  positions for each UTF-16 boundary needed by the payload, then map ranges.
- No other host module may contain byte→UTF-16 logic.

## Golden and tests

- Add non-ASCII fixtures: precomposed characters, surrogate pairs, combining
  marks, CRLF, and an astral character before a range.
- Core tests assert byte offsets; VS Code parity asserts the converted UTF-16
  positions match the current behavior.
- Add a performance check on the large fixture: projection conversion stays within
  10% of the current path.

## Compatibility and rollback

- This is a wire-format change; ship core, protocol and adapter together with a
  version bump.
- Reverting the change returns the core to UTF-16 and removes the adapter
  conversion; no persisted data depends on the offsets.
- Keep the old UTF-16 golden values in a migration test until the adapter parity
  suite passes.
