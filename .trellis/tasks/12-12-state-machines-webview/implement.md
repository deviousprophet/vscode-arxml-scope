# Implement

## 1. Audit

- [x] Read all five machines' state surfaces before converting any.
- [x] Classified four as `explicit` with the structure that makes the claim checkable.

## 2. Conditions draft migration

- [x] Replace `editingConditionRow: any = null` with the `ConditionDraft` union plus `draftRow()`
      and `isDraftRow(row)`.
- [x] `openConditionEdit` records `kind` from the row; `cancelConditionEdit` captures whether the
      draft was a new row before clearing it, so it still detaches instead of restoring.
- [x] Replace all nine decision sites (483-style guards, `cancelOtherConditionEdit`, commit, cancel,
      `focusExistingConditionDraft`, remove, clear, mount reset).
- [x] Leave `data-new` / `data-editing` on the element as the render channel.

## 3. Inventory

- [x] `docs/agents/STATE_MACHINES.md`: conditions editor → `migrated`; search bar, find widget, diff
      find and context menu → `explicit`, each naming its structure.

## 4. Verification

- [x] `npm run check-types` — 0 errors.
- [x] `conditionsPanel` suite — 11 passing, unmodified.
- [x] `npm run lint`, `npm test` on the full tree.
- [x] No markup or CSS change, so `design:lint` and the preview geometry proofs are not implicated.

## Rollback points

After the audit (no code touched), and after the union lands (behaviour-preserving, 11 tests green).
