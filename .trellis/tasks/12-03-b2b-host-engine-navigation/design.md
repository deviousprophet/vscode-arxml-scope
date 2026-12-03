# Design — B2b host IO, watching and navigation

## Current path

The host owns file reads/watching and routes navigation; the engine will own the index.

## Change

- Connect the host file IO/watcher to the Rust index.
- Route navigation through the engine index.
- Keep lazy replay and crash isolation from A3.
- Do not create a second source of truth.

## Tradeoffs

File watching stays in the host first; moving it into the engine is a later decision. This task only wires the engine index.
