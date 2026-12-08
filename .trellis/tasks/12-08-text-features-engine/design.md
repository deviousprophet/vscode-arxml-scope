# Design — Text features in the engine

Related: `prd.md`, `research/text-features-engine.md` (created in step 1).

## Current shape

`src/host/textFeatures.ts` registers five providers (symbols, definition, references, links, hover). It builds a host-side `EcucDocumentModel` by calling `scanEcucValues(document.getText())`, then derives the answers with the pure helpers in `src/core/text/arxmlFeatures.ts` (`documentSymbols`, `refTokens`, `refTokenAt`). Definition and reference resolution already ask the engine through `IndexService` / `CoreEngine` (`index.definitionEntry`, `index.resolveTarget`, `index.referencesFor`). The host is authoritative only for the text buffer, the token at a position and the answer formatting.

The Rust engine already builds the same ECUC model in `rust/arxml-core/src/ecuc/` (scanner, model, node ids) and owns the workspace index in `rust/arxml-core/src/index/`. The missing piece is the text projection of that model and the five answers.

## Current base

Rebased onto `main` at `ef6da79`: Windows/Linux only, the uniform full CI, and the byte-chunked index transport are already present. `EngineClient.request` joins chunked bodies, so additive `text.*` requests can return a single JSON value normally. No macOS or path-aware CI assumptions apply.

## Boundary

One new request family, `text.*`, handled in `rust/arxml-engine/src/main.rs` and wrapped by `src/host/engine/coreEngine.ts`:

| Request | Fields | Response |
|---|---|---|
| `text.open` | `uri`, `version` (body: UTF-8 text) | `{ version }`; replaces any cached model for `uri` |
| `text.close` | `uri` | `{}` |
| `text.symbols` | `uri`, `version` | `SymbolData[]` |
| `text.token` | `uri`, `version`, `offset` | `RefToken \| null` |
| `text.links` | `uri`, `version` | `LinkSpan[]` |
| `text.hover` | `uri`, `version`, `offset` | `HoverData \| null` |

- `text.open` is sent lazily: the host compares `document.version` with the engine's cached version and sends the text once per change, before the first request that needs it. Outline, links and hover after typing reuse the cached parse.
- `text.*` is read-only and separate from `doc.*`. `doc.*` is the ECUC-editor session (rows, edits, plan); sharing it would couple two lifecycles. Both use the same `ecuc` scanner/model code inside the engine.
- Offsets and ranges on the wire are **UTF-16 code units** into the document text, the same convention as `FileIndex.range`. The scanner/model records UTF-16 offsets directly, so the engine passes them through; the host converts offsets to line/character with its own line-start table, exactly as `IndexService` results are converted today.
- The protocol is additive. `engine:smoke` gains one `text.symbols` round trip so a binary without the family fails in CI, not in the editor.

## Engine implementation

New `rust/arxml-core/src/text/` module:

- `mod.rs` — `TextDocument` holding the document version plus the parsed `EcucDocumentModel` and its `NodeIndex`, and the per-URI cache dropped on `text.close`/`text.open`. The scanner ranges are already UTF-16, so there is no separate byte map.
- `tokens.rs` — port of `refTokens`/`refTokenAt` over `EcucDocumentModel`: definition refs on modules, containers, parameters and references, plus reference targets, in declaration order. Range rules and the inclusive-containment rule are copied from `arxmlFeatures.ts`.
- `symbols.rs` — port of `documentSymbols`: module → container → parameter/reference tree, names, details, kind and selection ranges.
- `links.rs` — links for the same tokens resolved through the workspace index (`definitionEntry` / `resolve_target`), returning `{range, target: file, targetRange}`. Unresolved tokens produce no link, matching today.
- `hover.rs` — the current hover markdown built from the token, its definition entry and the resolved copies; same sections and escaping order as `src/host/textFeatures.ts`. Formatting lives here so the host only wraps `vscode.Hover`.

`main.rs` registers the six commands, reuses the engine's existing workspace for resolution and returns JSON through the existing envelope. Unit tests use the committed `src/test/fixtures` files through the core crate (no engine process required).

## Host implementation

`src/host/textFeatures.ts` becomes five adapters plus one small helper `ensureText(engine, document)`:

- `ensureText` sends `text.open` when the cached version differs; it never scans the text.
- `provideDocumentSymbols` → `text.symbols`.
- `provideDefinition` → `text.token`; a `definition` token calls `definitionEntryAsync`, a `target` token calls `resolveTargetAsync` (unchanged resolution).
- `provideReferences` → `text.token`, then `index.referencesFor` (unchanged).
- `provideDocumentLinks` → `text.links`; wrap each span in `vscode.DocumentLink`.
- `provideHover` → `text.hover`; wrap in `vscode.Hover` with the same range.
- `onDidCloseTextDocument` sends `text.close`.

No provider imports `scanEcucValues`, `buildNodeIndex`, `innermostNodeIdAt` or `core/text/arxmlFeatures`. The engine handles "which element is at this offset" through `text.token`.

## Parity and conformance

- `src/core/text/arxmlFeatures.ts` moves to `src/test/parity/oracleText.ts` at the flip commit and is imported only by tests, mirroring `oracleRows.ts`.
- `src/test/parity/textParity.test.ts` compares engine JSON with the oracle for every fixture: symbol trees, token at each token start/end/inside, link sets, hover payloads. Intentional differences go to `src/test/parity/intentional-differences.json` with a reason.
- Encoding cases: UTF-8, UTF-8 with BOM, CRLF, XML entities and a multi-byte character adjacent to a token. Each asserts the same UTF-16 offsets and the same VS Code positions.
- `TEST_PLAN.md` gets TEXT-01..TEXT-06 rows named by the tests.

## Performance

- Outline, links and hover parse once per document version in the engine; the host performs no XML work.
- The measurement harness records `text.open`, `text.symbols`, `text.token`, `text.links` and `text.hover` on the 26 MiB fixture in `research/text-features-engine.md`; the target is no host-thread task above 50 ms and bounded engine answers.
- The text cache holds one document per open text buffer; closing the buffer drops it. Nothing is retained for files the user is not editing.

## Failure and rollback

- Engine unavailable or timing out: the providers return no symbols/links/hover and an empty definition/result, and the existing engine status/log explains the state. There is no TypeScript fallback.
- Rollout is additive: engine commands first (no behaviour change), then the host flip, then deletion. Reverting the flip commit restores the TypeScript path; reverting the deletion is unnecessary because the oracle remains in tests.
- The change does not touch save/edit behaviour, so no migration or data risk.

## Deletion boundary

Delete from the product path only what the flip makes dead: the imports and helpers in `src/host/textFeatures.ts` and `src/core/text/arxmlFeatures.ts`. `offsets.ts`, `xmlText.ts` and `encoding.ts` stay until the validation port (R3) and the diff/search owners no longer use them; this task does not delete shared text utilities.
