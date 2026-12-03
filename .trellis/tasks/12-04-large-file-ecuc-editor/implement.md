# Implement: large-file open warning

## Checkpoint 1: measure for defaults and wording

- [ ] Add a scale option to `ecucLargeFixture` for 20 MiB, 50 MiB and larger
  synthetic sizes.
- [ ] Extend `capacityMeasure.test.ts` to open the real provider with the real
  engine, not the old TS scanner/row path.
- [ ] Record host RSS before/after, peak RSS, row count, engine memory, first paint
  and one edit round trip for the reachable sizes.
- [ ] Record the same for a diff pair at the proposed diff threshold.
- [ ] Write the numbers to the task `research/` and
  `docs/contributor/BENCHMARKS.md`.

**Decision:** default `arxmlScope.ecuc.largeFileLimitMB` is 20 and the hard limit is
50, the VS Code sync ceiling. Use the measured cost in the warning text. Do not introduce a block based on this measurement; the bypass
stays available.

## Checkpoint 2: policy and provider warning

- [ ] Add `src/core/ecuc/documentSize.ts` with `decisionFor(bytes, settings)` and
  `none | large | hard`; it never returns a blocked state.
- [ ] Replace the `MAX_ECUC_DOCUMENT_BYTES` refusal in
  `ecucEditorProvider.ts` with the warning.
- [ ] Show a modal with `Open Anyway` and `Open in Text Editor`; dismissing shows
  a webview notice page with the same actions.
- [ ] `Open Anyway` continues the normal editor path with no feature changes.
- [ ] Remove the automatic `vscode.openWith(..., 'default')` from the size path.
- [ ] Add the `arxmlScope.ecuc.largeFileLimitMB` setting, default from the
  measurement, with warning text about memory.
- [ ] Boundary tests: below, at, and above the soft and hard limits; bypass opens;
  text is only an explicit choice; warning is not re-shown on edit.

## Checkpoint 3: keep limits independent

- [ ] Assert `arxmlScope.ecuc.largeFileLimitMB` does not alter
  `arxmlScope.index.maxFileSizeMB`, validation or cross-file rules.
- [ ] Verify a warned file below the index limit is still indexed and validated.
- [ ] Verify a warned file above the index limit keeps the existing unindexed
  reason and does not claim the open warning caused it.
- [ ] No large-file feature flags, no disabled validation, no read-only mode.

## Checkpoint 4: diff

- [ ] Give `diffPanel` its own warning decision and threshold; it never auto-opens
  the text editor.
- [ ] `Open Anyway` keeps the existing diff path. No feature gating.
- [ ] Add boundary and bypass tests for the diff decision.

## Checkpoint 5: finish

- [ ] Update `docs/user/ECUC_EDITOR.md`, contributor docs and the changelog.
- [ ] Run the full gates:
  `npm run check-types`, `npm run lint`, `npm run compile-tests`,
  `npx vscode-test`, boot gate, `npm run engine:smoke`, `npm run rust:test`,
  `npm run parity:index`, `npm run benchmark:index`.
- [ ] Run the capacity harness at 20 MiB, 50 MiB and the larger synthetic sizes and
  attach the numbers.
- [ ] Preview note: the notice page is a host modal/static page, not a DESIGN.md
  layout state; it is covered by the extension-host warning test and the static
  page test instead of the diff/editor preview states.
- [ ] Commit one concern per commit; no suppression or skipped warning test.

## Stop conditions

- The warning cannot be shown without re-rendering on every edit. Fix the
  once-per-open scope before continuing.
- A product choice is needed for the dismissed-dialog page. Prefer the recoverable
  notice page with the same two actions; report if that changes the intended UX.
- The measurement cannot open 50 MiB at all. Keep the measured warning default,
  keep the bypass, and report the number; do not turn it back into a hard block.
