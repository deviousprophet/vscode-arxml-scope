# B1a Rust streaming tokenizer and index builder

## Goal

Port the streaming tokenizer and per-file index builder to Rust with the existing offsets and encoding behavior.

## Requirements

- Port the tokenizer and index builder.
- Preserve offsets, encoding handling and the index value model.
- Add golden cases against the TypeScript output.

## Acceptance Criteria

- [ ] Golden cases match the TypeScript index builder.
- [ ] Offsets and encodings are unchanged.
- [ ] The Rust path is exercised by the engine.

## Dependencies / Notes

- Parent: v0.15.0 release.
- TypeScript remains the oracle until parity.

## Out Of Scope

- The workspace index and reverse map (B1b).
