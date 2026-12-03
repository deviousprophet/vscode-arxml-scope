# Implementation plan — disabled rows and value-column alignment

## 1. Preview fixture

- Add an editor preview state (`editor-condition-disabled`) using the syscond fixture with a disabling value (`SelfOff`, or an `all-cases`-style container condition).
- Select the disabled container.
- Inspect the DOM: `.arxml-disabled` class, computed opacity, line text.

## 2. Failing proof

- Add a webview/preview assertion that the disabled container and its child carry the disabled style.
- Add a provider round-trip test with a container condition: save the value, assert the pushed row and its descendant are `disabled`, then enable and assert they clear.
- Run the focused tests; the first failing assertion identifies the broken link.

## 3. Fix the disabled render

- If the decoration is missing: fix the page→host→page application (conditions message, document push, or `applyRows`).
- If the class is present but invisible: raise the CSS specificity for `.monaco-editor .view-line.arxml-disabled` and ensure the selected/subtree background does not override the opacity.
- Keep the decoration on the container header and its descendants; do not special-case parameters.
- Do not change the condition model or protocol.

## 4. Conditions value-column alignment

- Render one value slot for every row.
- Put the committed `.condition-value-text` or the `unknown` `.condition-state` in that slot.
- Keep the actions column for edit/remove or save/cancel only.
- Preserve the 18ch value width and reserved action width; edit mode must not move the columns.
- Update `renderConditionRow`, `appendConditionValueText`, the state renderer, `updateConditionRowState` and the CSS.
- Update the panel tests that query the state/value elements.

## 5. Tests

- Preview/DOM: disabled container + child class/opacity.
- Provider: container condition disables subtree and clears on enable.
- Panel: committed value and unknown state share the value column geometry; edit does not shift columns.
- Existing discovery, draft, Clear, Remove, Save/Cancel, condition evaluation and editor suites.

## 6. Gates

1. `npm run check-types`
2. `npm run lint`
3. `npm test`
4. `npm run engine:smoke`
5. `npm run rust:test`

## 7. Rollback

- Revert the CSS/decoration change to restore today's render.
- Revert the value-slot DOM change to restore the current panel; the protocol and persisted data are untouched.
