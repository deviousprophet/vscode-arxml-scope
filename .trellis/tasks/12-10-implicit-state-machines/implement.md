# Implement

Ordered. Each slice leaves the tree green, so a revert point exists after every step.

## 1. Primitive

- [ ] `src/core/stateMachine.ts`: `Machine`, `Transition`, `dispatch`. No imports.
- [ ] `src/test/core/stateMachine.test.ts`: every legal transition; an illegal event on every
      state returns `{ ok: false, from, event }`; `states` covers the table's keys.
- [ ] `npm run check-types && npx mocha --grep stateMachine` (or the suite the file lands in).

## 2. Details field machine

- [ ] Declare the machine next to the type it governs in `detailsEditor.ts`:
      states `clean | draft | pending | refused`, events `edit | save | accept | refuse | discard`.
- [ ] Replace `DetailsEdit.pending` with the state value; keep `original` as the baseline the
      `clean` state is derived from.
- [ ] Route `detailsPreview`, the save path, the accept path, `restoreDetailsError` and
      `cancelDetailsEdit` through `dispatch`. No `if` may set the field's state directly.
- [ ] Preserve: a refusal surviving a re-scan, Escape restoring the value, Enter not committing.

## 3. One-shot intents

- [ ] Fold `pendingMove`, `pendingFieldFocus` and `flashId` into the same module as explicit
      events consumed on the next render, so their relative order is stated once rather than
      implied by assignment order.
- [ ] Delete the module-level nullable variables once nothing reads them.

## 4. Observability

- [ ] Set `data-field-state` on the field row as a pure function of the machine state.
- [ ] Webview test asserting `clean`, `draft`, `pending`, `refused` through real interactions,
      not by poking the attribute.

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
