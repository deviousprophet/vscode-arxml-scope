# Design — B1b Rust workspace index

## Current path

`src/core/index/workspaceIndex.ts`, `glob.ts`, `rebuildGuard.ts`; the reverse map is copy-aware and the index handles exclude globs and encodings.

## Port

- Move the workspace index and reverse map into the Rust engine.
- Preserve exclude-glob and encoding behavior.
- Keep the same query surface for definitions/navigation.
- Compare the full workspace result against TypeScript on a golden set.

## Tradeoffs

File discovery may stay in the host initially; the index data structure moves first. Do not move the watcher in this task.
