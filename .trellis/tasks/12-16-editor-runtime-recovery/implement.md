# Implement — parent integration plan

This parent is coordination/integration only; each child owns its own code and
gates. Parent work is the integration scenario, cross-child dependency checks and
spec updates.

## Before any child starts

- [ ] Read `design.md` "Verified facts" and "Corrections to the first plan draft".
- [ ] `npm ci`, `npm run engine:build`, `npm run check-types`, `npm run lint`,
      `npm run rust:test` on the branch base.
- [ ] Confirm fixture tooling: `ARXML_LARGE_DOC_PROOF=1 ARXML_LARGE_DOC_PROOF_MIB=100`
      (after `npm run compile-tests`) works on this machine; note disk space.

## Child order (canonical in HANDOFF.md)

1. `12-16-engine-doc-lifecycle` (repro first)
2. `12-16-index-validation-liveness` (shared queue at `EngineClient` boundary,
   no repaint on notify)
3. `12-16-find-reliability` (may run in parallel with 1/2; latency re-measure after 2)
4. `12-16-workspace-scale-index` (after 2; includes 100 MB open-doc index chunk path)
5. `12-16-progressive-first-paint`
6. `12-16-incremental-search-freshness` (after 3, 5)
7. `12-16-incremental-parse-resync` (after 5, 6)
8. `12-16-demand-first-scheduling` (after 2, 4)
9. `12-16-diff-semantic-parity` (independent, any time)

## Integration scenario (parent acceptance)

- [ ] Scripted: open 100 MB fixture, close it, open a second file, search, edit
      one value, diff a pair, validate — no window reload; status spinners settle;
      no "request exceeds the frame limit" in the log; no full row repost to an
      open editor on index notify.
- [ ] Repeat after a forced engine restart: no text reads of unchanged workspace
      files, live documents replay, rows/search answer.

## Spec updates after children land

- [ ] Update `.trellis/spec/frontend/editor-lifecycle.md` if contracts changed.
- [ ] Update `.trellis/spec/frontend/editor-lifecycle-diff-text.md` (diff/text
      scenarios) if diff/text contracts changed.
- [ ] Update `.trellis/spec/frontend/diff-matching.md` only if parity found a real
      pairing rule difference.

## Gates (parent)

`npm run check-types`, `npm run lint`, `npm test`, `npm run engine:smoke`,
`npm run rust:test`.

## Rollback

Per child revert; no cross-child migration. Parent merges only with all child
gates green and the integration scenario passing.
