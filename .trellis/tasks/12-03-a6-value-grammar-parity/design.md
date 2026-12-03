# Design — A6 value grammar parity

## Current paths

- TypeScript scalar validation: `src/core/ecuc/validate.ts`.
- Rust scalar validation: `rust/arxml-core/src/ecuc/validate.rs` (a port with the same intent).
- The Rust engine does not expose a `validate` request.

## Preferred shape

A shared golden table (JSON) of value, short-name and definition-ref cases consumed by both the TS test and the Rust test. One boolean grammar, one float grammar, quoted text, escapes and malformed inputs. No protocol change.

## Alternative

An engine `validate` request that replaces the TS copy. Only choose it if the table cannot represent the needed context; it adds a protocol contract and a round trip.

## Tradeoffs

The table is duplicated test data, not duplicated logic; it is the smallest proof of parity. The engine validate path removes duplication but couples validation to the engine availability.
