# Design — B1a Rust index builder

## Current path

TypeScript `src/core/index/indexBuilder.ts`, `xmlStream.ts`, `indexModel.ts`; the Rust `arxml-core` owns scanner/rows but not the workspace index.

## Port

- Streaming XML tokenizer and per-file index builder in Rust.
- Preserve offsets, encoding handling and the `IndexElement` value model used by definitions, copy and validation.
- Expose a builder API from `arxml-core` and call it from `arxml-engine`.
- Golden cases compare the Rust output with the TypeScript index.

## Tradeoffs

The TS index stays the oracle until `parity:index`. Do not change the index shape and the protocol in the same step.
