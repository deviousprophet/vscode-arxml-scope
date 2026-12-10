# Implement

Ordered. Each slice leaves the tree green, so a revert point exists after every step.

## 1. Primitive

- [ ] `src/core/stateMachine.ts`: `Machine`, `Transition`, `dispatch`. No imports.
- [ ] `src/test/core/stateMachine.test.ts`: every legal transition; an illegal event on every
      state returns `{ ok: false, from, event }`; `states` covers the table's keys.
- [ ] `npm run check-types && npx mocha --grep stateMachine` (or the suite the file lands in).

## 2. Details field machine

- [x] Declare the machine next to the type it governs in `detailsEditor.ts`:
      states `clean | draft | refused`, events `edit | refuse | discard`. No `pending` — the
      panel owns no in-flight write (correction recorded in `design.md`).
- [x] Replace `DetailsEdit.pending` with the state value; keep `original` as the baseline the
      `clean` state is derived from.
- [x] Route the edit, accept and refusal paths through `dispatch`. No `if` may set the field's
      state directly.
- [x] Preserve: a refusal surviving a re-scan, Escape restoring the value, Enter not committing.

## 3. One-shot intents

- [x] Audit `pendingMove`, `pendingFieldFocus` and `flashId`. All nine assignment sites set
      `null`, so none had a producer and the consuming chain was a no-op. Deleted instead of
      folded into the machine.
- [x] Remove `focusAdjacentParameter` from `DetailsEditorHost`, `editorMonaco.ts` and the test
      fixture, since its only consumer was the deleted chain.

## 4. Observability

- [x] Set `data-field-state` on the field row as a pure function of the machine state.
- [x] Webview test asserting `clean`, `draft` and `refused` through real interactions.

## 5. Inventory

- [ ] `docs/agents/STATE_MACHINES.md`: table of every machine found. Columns: machine, evidence
      (file:line), states, owner, status. Status is `migrated` for the details field and
      `follow-up` for the rest.
- [ ] Cover at minimum: details field, details one-shot intents, sidebar chrome
      (`SidebarUiState`), search (`searchState.ts`), conditions draft, engine process
      (`EngineProcessState` + its `setState` call sites), host panel maps, diff session.
- [ ] Link it from `.trellis/spec/frontend/index.md` so the spec index stays the entry point.

## 6. Verification

- [ ] `node esbuild.js`
- [ ] `npm run check-types`
- [ ] `npm run lint`
- [ ] `npm test`
- [ ] `npm run engine:smoke`
- [ ] `npm run rust:test`
- [ ] `npm run design:lint` only if DESIGN.md-governed markup or CSS changed — expected: no.
- [ ] `ux-review` preview for the details-panel states, to confirm geometry is unchanged.

## Rollback points

After slice 1 (pure addition), after slice 2 (behaviour preserved, flag removed), after slice 3.
Slices 4 and 5 are additive.
