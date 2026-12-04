# Neutral coordinate semantics in arxml-core

## Goal

Remove the Monaco/VS Code UTF-16 offset convention from the core contract. Other
hosts speak bytes or Unicode scalar values; only the VS Code adapter should convert
to UTF-16.

## Requirements

- Choose one neutral core coordinate: **UTF-8 byte offsets** (the Rust-native
  choice). Document it on `Range`, line starts, diagnostics and search results.
- Core parsing, index, diff, search and validation produce UTF-8 byte offsets.
- The stdio protocol carries the same neutral offsets and advertises the
  coordinate model in its capabilities.
- The VS Code adapter converts UTF-8 offsets to UTF-16 at its boundary, keeping
  current editor positions, diagnostics, hovers, links and diff behavior.
- Golden fixtures store the neutral offsets; parity tests compare the VS Code
  projection after conversion.
- Non-ASCII fixtures cover precomposed, surrogate-pair and combining characters.

## Acceptance Criteria

- [ ] `arxml-core` public model and API contain no UTF-16-specific offsets or line
  starts.
- [ ] The engine protocol identifies its coordinate model; a client can reject an
  unsupported model.
- [ ] The VS Code host converts to UTF-16 in one adapter module; no other host code
  converts.
- [ ] Non-ASCII golden cases pass for index, navigation, validation and diff.
- [ ] Navigation/diff performance stays within 10% of the current UTF-16 path on
  the large fixture, or the conversion is shown to be one pass over line starts.
- [ ] Existing VS Code behavior and tests remain green.

## Constraints

- Do not keep two coordinate systems in core.
- Do not change the editor's user-visible positions; the adapter owns that.
- Keep the protocol version bump explicit.

## Out Of Scope

- Changing the parser algorithm or the line-ending policy.
- A generic coordinate abstraction for every language; one documented model.
