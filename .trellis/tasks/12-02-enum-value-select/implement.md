# Implementation plan — indexed enum value selector

## 1. Control mode

- In `src/webview/components/detailsEditor/detailsEditor.ts`, add `enumLiterals(data)` and `detailsValueControl(row, data)`.
- Keep the existing Boolean test first; only return `enum` when the resolved definition is an enumeration and has at least one literal.
- Keep the text path unchanged for unindexed/ambiguous/empty-literal definitions.

Validation: focused component test with and without `data.definition`.

## 2. Enum options

- Add `appendEnumOptions(select, literals, current)`.
- Always add the empty option (`—`, value `''`).
- Add literals in definition order, deduplicated.
- Add `"<value> (not in definition)"` for a non-empty current value outside the literals.
- Set the selected value to the effective `draft ?? original`.

Validation: literal, unknown, empty, duplicate literal and draft-rebuild cases.

## 3. Draft and sync

- Branch `detailsValueDraft`/`detailsValueOriginal` on the control kind.
- Mark enum selects with `data-value-mode="enum"`.
- In `syncDetailsField`, for an enum select only, add/update the unknown option when the incoming value is not in the list, then select it.
- Ensure `detailsRegisterKeydown`’s existing `change` handler previews the new value; no new event path.
- Leave Boolean rejection and text input handling exactly as they are.

Validation: select an option and assert `previewEdit` receives the literal; simulate an external unknown value and assert the option is shown.

## 4. Tests

Extend `src/test/webview/components/detailsEditor.test.ts`:

- Enum with `FAST`, `SLOW` and value `FAST` → select options `—`, `FAST`, `SLOW`; `FAST` selected.
- Unknown `TURBO` → `TURBO (not in definition)` selected.
- Empty value → `—` selected.
- Draft `TURBO` over value `FAST` → unknown option selected after rebuild.
- No definition, ambiguous definition, or empty literals → text input.
- Changing the select value dispatches `previewEdit` with the literal.
- `syncDetailsField` adds an unknown option for an enum select.

## 5. Docs and spec

- `docs/user/ECUC_EDITOR.md`: note that indexed enum definitions turn the Details value control into a literal selector; unknown values stay visible as “not in definition”.
- `.trellis/spec/frontend/components/component-details-editor.md`: add the enum control contract and fallback.
- `.trellis/spec/frontend/editor-lifecycle.md` only if the draft wording needs a one-line clarification.

## 6. Gates

1. `npm run check-types`
2. `npm run lint`
3. `npm test`
4. `npm run engine:smoke`
5. `npm run rust:test`

## Rollback points

- The change is confined to the Details value control and its tests/docs.
- Removing the `enum` branch restores today’s text input; no protocol or index rollback is needed.
