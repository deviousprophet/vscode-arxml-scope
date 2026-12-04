# Design: CLI conformance consumer

## Shape

```text
arxml-cli parse <file> --json
arxml-cli index <files...> --json
arxml-cli diff <left> <right> --json
arxml-cli search <file> <query> --json
```

Each command calls `arxml-core` directly. The CLI is a thin adapter: argument
parsing, file IO, JSON serialization, exit codes. It does not reimplement parsing
or rows.

## Conformance

- Store expected JSON under `rust/arxml-cli/tests/golden/`.
- Run the same fixture set as `arxml-core` golden tests.
- Compare a stable projection, not internal structs: element paths/ranges,
  definition metadata, diff rows/summary, search matches.
- A mismatch prints the first JSON path and exits non-zero.

## Exit codes

- `0` success
- `2` invalid arguments
- `3` unreadable input
- `4` golden/conformance mismatch

## CI

Add a CLI conformance step to the Rust job or a dedicated small job. It runs on
the same four platforms as the engine build, or at least Linux plus one Windows
host, to prove portability.

## Compatibility

CLI JSON is versioned with the protocol/core version. Additive fields are allowed;
breaking changes bump the version. No VS Code types cross the crate boundary.
