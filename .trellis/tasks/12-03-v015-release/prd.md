# v0.15.0 hardening and Rust index release

## Goal

Ship one `0.15.0` release that combines Track A hardening and the Track B Rust workspace index/navigation port. The release is larger than the earlier split recommendation; sequence Track A first, then the index, and tag only when every gate below passes.

## Release Position

- Previous release: `0.14.2`
- This release: `0.15.0` (minor)
- Next: `0.16.0` Rust validation, then `0.17.0` text features/cutover
- Source plan: `H:\\workspace\\ARXML_EXTENSION_FEATURE_PLAN.md`, Track A + Track B

## Ship Order

| Phase | Units | Gate |
|---|---|---|
| 1 | A5 extension-host boot test, A1 condition-aware conflicts | Release gate; do not tag without both |
| 2 | A2 capacity, A3 crash isolation, A4 supervisor memory | Reliability |
| 3 | A6 grammar parity, A7 cleanup, A8 Monaco sharing, A9 fuzz, A10 runbook | Parity/cleanup |
| 4 | B1a index builder, B1b workspace index, B2a definitions/navigation, B2b host IO/watching/navigation, B3 parity:index, B4 benchmarks | Index gate |
| 5 | diff-git-review: Git revision compare, folder compare, export | Review-workflow gate; pulled forward from v0.19.0 |

A8 packaging targets is a standalone deferred task; it is not part of this release.

## Release Gates

- A5: real editor and diff boot pass on a cold start and a slow Monaco worker.
- A1: listed fixtures pass and a real multi-ECU/variant run shows no new false errors.
- A2: measurements are recorded and the cap is below 512 MiB with a clear path above it.
- A6: one value grammar is proven by a shared golden table or an engine validate request.
- A9: scheduled fuzz job and triage; A10: runbook beside the parity manifest.
- A7: one product renderer and a clean `.fallowrc.json`.
- B3: `parity:index` passes on the golden set and intentional differences are recorded.
- Git revision compare, folder compare and export pass their focused tests; the existing two-file diff, merge and copy stay unchanged.
- Editor, diff, definitions, copy-aware resolution and navigation behave unchanged.
- `npm run check-types`, `npm run lint`, `npm test`, `npm run engine:smoke`, `npm run rust:test`, preview/host proofs and a real multi-file workspace soak pass.

## Release Decision

- The TypeScript index remains the fallback in `0.15.0` even when the Rust index is active.
- Removing the TypeScript index is `0.16.0`, after the parity soak. Do not delete it in this release.

## Open Decisions

- A1: separate-file variants, conditional elements, module conditions, or all three?
- A2: refuse above the cap, or open read-only?
- A6: shared golden table first, or an engine `validate` request?
- B2b: reuse the host watcher or move watching into the engine?
- B3: exact TypeScript parity or documented intentional differences?
- Index removal: `0.16.0` after soak, as stated above.

- Review workflows: Git revision compare, folder compare and export (diff-git-review, pulled forward from v0.19.0).

## Out Of Scope

- A8 packaging targets and any new native target before the decision.
- Rust validation (v0.16.0), text features/cutover (v0.17.0).
- Rows windows, first row store, the 2 MiB rows and 0.8 s first-load targets.
