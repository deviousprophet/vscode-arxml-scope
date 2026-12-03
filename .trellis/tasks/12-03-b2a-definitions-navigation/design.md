# Design — B2a definitions and navigation

## Current path

`src/core/index/definitions.ts` and the navigation queries in the host. Copy-aware resolution is part of the index contract.

## Port

- Definition resolution, copy-aware resolution and navigation queries in Rust.
- Keep the TypeScript result as the comparison oracle.
- Cover goto-definition, references and the copy-aware cases.

## Tradeoffs

Navigation is user-visible; parity must include the editor and diff paths, not only the index unit test.
