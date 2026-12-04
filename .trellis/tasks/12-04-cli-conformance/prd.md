# Make arxml-cli a first-class conformance consumer

## Goal

Promote `arxml-cli` from a debug helper to a supported non-VS Code consumer of
`arxml-core` and `arxml-protocol`, with golden answers that prove the engine is
host-neutral.

## Requirements

- Define stable commands for parse/index/diff/search against files or stdin.
- Emit machine-readable JSON and stable exit codes; no VS Code types.
- Use `arxml-protocol` for any wire/frame code; no duplicate protocol code.
- Run the same golden fixtures as the Rust tests and compare committed answers.
- Add CLI conformance to CI on all supported platforms.
- Document the commands as a public adapter, not "debug only".

## Acceptance Criteria

- [ ] `arxml-cli` builds and runs without VS Code/Node.
- [ ] Index, diff and search commands reproduce the committed golden answers.
- [ ] Exit codes and JSON are documented and tested for success, invalid input
  and missing file.
- [ ] CI runs the CLI conformance suite.
- [ ] `rust/README.md` presents the CLI as a supported consumer.

## Constraints

- No new parser; call `arxml-core`.
- No interactive UI or long-lived server; a batch CLI is enough to prove reuse.
