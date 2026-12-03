# Design — B3 index parity

## Current path

The existing parity suite is in `src/test/parity`; there is no `parity:index` script. The TypeScript index is the oracle.

## Shape

- Add `scripts/parity-index.mjs` or a `src/test/parity/index` suite.
- Compare index elements, reverse map, definitions, copy-aware resolution and navigation on golden workspaces.
- Record intentional differences in a checked-in file; fail on unrecorded differences.
- Make parity the removal gate for the TypeScript index.

## Tradeoffs

Read-only parity on golden workspaces; do not compare transient timing. The TypeScript index may remain as a fallback after 0.15.0.
