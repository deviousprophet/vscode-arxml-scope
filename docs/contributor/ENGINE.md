# The Rust engine

ARXML Scope runs its ECUC core in a separate Rust process. This page is the operator-facing summary:
what the process is for, how it is supervised and how to inspect it. The wire protocol table and the
Rust crate layout live in [`rust/README.md`](../../rust/README.md); the host session contract lives in
[`editor-lifecycle.md`](../../.trellis/spec/frontend/editor-lifecycle.md).

## Why a process

- A native failure cannot take the extension host down.
- The same engine is reusable for a language server and a CLI.
- The host stays glue and rendering.

There is no TypeScript fallback for the document core and no engine setting. Activation fails when the
engine is missing, unsupported or speaks another protocol. (A panel that cannot open an engine handle
can stay on the host-side TypeScript row path for that session; that is a degraded panel, not a second
core.) The engine also owns the workspace index: parsing, the workspace store, definitions, the
reverse map and navigation. `IndexService` keeps only the indexed URIs and the change bookkeeping;
validation consumes a read-only snapshot projection. There is no in-process index fallback.

## Lifecycle

1. Activation starts one process and completes a `hello` handshake.
2. The supervisor tracks every open document with its URI, change count and row options;
   the document text is re-read from VS Code on demand instead of being retained.
3. If the process exits, in-flight requests reject and the supervisor spawns a new
   process with bounded backoff.
4. Live documents are reopened with their last text; host document ids stay stable.
5. After repeated failures the supervisor stops and reports an actionable error.

The supervisor never writes a file. The engine answers data, plans and patches; the
host applies one buffer change, so undo, dirty state and save stay the custom document's.

## Status and support

Run `ARXML Scope: Show Engine Status` from the command palette. It prints state,
engine version, protocol, pid, uptime, restart count, open documents, pending
requests, memory (native process RSS on Linux, Windows and macOS) and the last
error, and offers `Restart Engine`.

The VSIX ships `linux-x64`, `win32-x64`, `darwin-x64` and `darwin-arm64`. Any other
target fails activation with that list. Large documents use the chunked upload path
(8 MiB chunks, 512 MiB cap); single-frame open refuses above 64 MiB.

## Find and replace

The engine owns find: `doc.search` and `diff.search` apply case-sensitive,
whole-word and regex options over the visible row fields, and `doc.replace` returns
validated plans for parameter values and container short names. The page's find bridge
only maps those matches and draws Monaco's highlight marks.

## Source replay cost
The supervisor no longer retains a full copy of every open document. It keeps the
change count and re-reads the custom document's buffer when the engine needs the text
(reopen, restart, full resync). On a representative large document (about 26 MiB),
retained supervisor text dropped from about 16 MiB to about 4 MiB, and applying one
edit dropped from about 0.23 ms to about 0.006 ms because the text is no longer
rebuilt on every keystroke.

## Value grammar
Scalar validation uses one grammar for the TypeScript validator and the Rust port:

- Boolean is exactly `true` or `false`.
- Untyped numeric values accept `boolean | signed decimal | unsigned hex | decimal fraction`.
- Typed integer parameters additionally accept binary and negative hex literals.

The canonical cases live in `src/test/fixtures/valueGrammar.json`; both the
TypeScript and Rust test suites read the same table, so a grammar change fails on
whichever side drifts.

## Limits

- Cancelling a long diff is not supported yet; restarting the engine is the coarse
  cancel.
- A non-value edit still takes a full resync in the engine, about 1.7 s at 26 MiB.
- The first row store is still built in TypeScript when a panel opens and after a
  structural change.

Build, test and packaging commands for the engine are in
[DEVELOPMENT.md](DEVELOPMENT.md); the parity and gate rows are in
[TEST_PLAN.md](TEST_PLAN.md).
