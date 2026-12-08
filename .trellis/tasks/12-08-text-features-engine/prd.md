# Text features in the engine

## Goal

For v0.18.0, move the last text-domain logic out of the extension host and into the Rust engine: document outline (symbols), go-to-definition, find references, document links and hover. The host keeps the VS Code provider surface but answers every query from `CoreEngine`. The TypeScript text implementation survives only as the parity oracle and is deleted from the product path.

Source: this task's requirements are derived from this repository (the current providers, the engine protocol and the existing parity/spec rules). No external planning document is an input, a dependency or an authority for this task.

## Requirements

### R1. One owner

- The engine answers all five text features for `.arxml` documents: `text.symbols`, `text.links`, `text.hover`, and the existing `index.definition*` / `index.referencesFor` for definition and references.
- `src/host/textFeatures.ts` imports no product logic from `src/core/text/`. It adapts engine answers to `vscode.DocumentSymbol`, `Location`, `DocumentLink` and `Hover`.
- Definition and references keep using the engine index; no second resolution path is introduced.

### R2. Behaviour preserved

- For the v0.17.0 fixture corpus, the engine output matches the current TypeScript output exactly: same symbol tree and ranges, same link targets and ranges, same hover markdown, same definition targets and reference lists.
- Where a difference is intentional, it is recorded in one documented list and pinned by a test.
- Text coordinates crossing the engine boundary are UTF-16 code units relative to the document text, matching VS Code. The engine converts to and from its internal byte model at the boundary only.

### R3. Correct under real text

- Parity covers UTF-8, UTF-8 with BOM, CRLF, XML entities and multi-byte characters before and after a token.
- A hover and a definition request at the same logical position resolve to the same element the outline shows.

### R4. Engine-required, explicit failure

- There is no TypeScript fallback for text features. When the engine is unavailable, the providers return no result and the existing engine status message explains why.
- No new setting is added to switch engines or fall back.

### R5. Performance and responsiveness

- Outline, links and hover for a large document do not read or scan the whole document on the host thread; the host sends a document identity/position and receives a bounded answer.
- No single host-thread task introduced by this work exceeds 50 ms on the 26 MiB fixture; the measurement is recorded in the task research file.

### R6. Conformance and documentation

- The text parity suite is part of `npm test`; it fails when either implementation changes alone.
- `docs/contributor/TEST_PLAN.md` gains the text-feature rows the new tests prove.
- `.trellis/spec/frontend/` records the new engine ownership and the coordinate contract.

## Non-goals

- R3 validation port and `parity:validation` (v0.19.0).
- The full TypeScript cutover of validation, rows or diff (later release).
- Schema/XSD completion, new hover sections, new outline levels, or a hover redesign.
- Row windows, cancellation, extra platform targets.
- Any new user-visible feature beyond preserving the current five providers.

## Acceptance Criteria

- [ ] All five providers answer from engine data for `.arxml`; `rg "core/text/arxmlFeatures" src/host` returns nothing.
- [ ] `src/test/parity/textParity.test.ts` is green over every fixture plus the encoding/CRLF/entity cases; any intentional difference is listed and tested.
- [ ] `src/test/extension/textFeatures.test.ts` still passes with the engine-owned path.
- [ ] The product TypeScript text module is deleted; only the test oracle remains.
- [ ] No new setting exists; engine unavailability produces the existing status explanation and empty results.
- [ ] `npm run check-types`, `npm run lint`, `npm test`, `npm run engine:smoke`, `npm run rust:test`, `npm run rust:fmt`, `npm run rust:clippy` and `npm run design:lint` pass.
- [ ] Fallow matches the `main` baseline with no new findings.
- [ ] The 26 MiB text-feature measurement is recorded in `research/text-features-engine.md`.
- [ ] `TEST_PLAN.md`, the frontend spec and the changelog entry describe the engine ownership.

## Constraints

- One algorithm, two implementations only while parity is being proven; after the flip there is one implementation and one test oracle.
- No fixture above the repository's committed-fixture budget; generate large cases at test time.
- Additive engine protocol requests only; engine and extension ship together.
- Keep the change reversible: the flip and the deletion are separate commits.
