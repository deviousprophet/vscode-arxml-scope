# Implement: neutral UTF-8 coordinates

- [ ] Change `Range` and `lineStarts` in `arxml-core` to UTF-8 byte offsets.
- [ ] Add `TextCoordinates` (byte offset -> line/column) in core.
- [ ] Add `coordinates: "utf8"` to the protocol handshake and bump the version.
- [ ] Add `src/host/utf16Projection.ts`: one pass over the document text that
  converts byte ranges to UTF-16 for rows, diagnostics, hovers, links and diff.
- [ ] Replace every adapter conversion with the shared projection.
- [ ] Update golden fixtures and add non-ASCII/CRLF/astral cases.
- [ ] Run core tests, parity `npm run parity:index`, full `vscode-test`, engine
  smoke and the large-fixture projection performance check.
- [ ] Update `docs/contributor/ENGINE.md` and the protocol docs.

## Stop conditions

- The adapter conversion changes any user-visible position or diagnostic range.
- Projection conversion costs more than 10% on the large fixture and cannot be
  reduced to one pass. Stop with the measurement.
