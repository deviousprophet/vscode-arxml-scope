# Restore condition-driven enablement in the Monaco ECUC editor

## Goal

When a system condition value changes in the Conditions tab, the editor must visibly show which module, container and parameter rows are enabled or disabled, matching the pre-Monaco tree behavior.

## Reported Behavior

Giving a value to a system condition no longer changes the editor. The Conditions tab accepts the value, but affected rows do not become enabled/disabled.

## Investigation

The intended path is present on current `main`:

1. Conditions tab callback sends `{ type: 'conditions', entries }`.
2. Host `handleConditions` parses the entries, stores them and calls `session.push()`.
3. `session.push()` rebuilds rows with `conditionValues()`, so `buildRows` sets `disabled`/`disabledBy`.
4. The `document` push reaches the page, `applyRows`/`rebuildRows` → `refreshRows`, which updates condition rows, the disabled count and decorations.
5. `appendDisabledDecorations` paints `arxml-disabled` for every row with `disabled`.

The current blocker is the boot regression: `postToHost` throws after the double VS Code API acquisition, so the Conditions callback never reaches the host (`12-03-webview-api-double-acquire`). This task depends on that fix.

After the boot fix, verify the full path end to end. If the path still fails, repair the missing link rather than assuming the decoration is absent.

## Requirements

- A committed condition change must update the `disabled`/`disabledBy` state of every affected module, container and parameter row, including descendants of a disabled ancestor.
- Disabled rows must be visibly distinct in the Monaco editor (the existing `arxml-disabled` line treatment).
- The Conditions tab disabled count and row state must agree with the editor.
- Returning a condition to an enabling value must clear the disabled state.
- The Details condition state must continue to expose the evaluated condition.
- No change to condition expression parsing or validation rules.
- Add an end-to-end regression covering condition change → host row rebuild → editor decoration.

## Acceptance Criteria

- [ ] With a module/container/parameter governed by a condition, set the condition so it is false: the affected rows are disabled in the editor and the disabled count increases.
- [ ] Change the condition to an enabling value: the rows re-enable and the count returns.
- [ ] The same is visible for a disabled ancestor and its descendants, not only the row carrying the condition.
- [ ] The Conditions callback reaches the host and posts exactly the same entries as the panel shows.
- [ ] The regression fails on the pre-fix boot state and passes after both tasks.
- [ ] `npm run check-types`, `npm run lint`, `npm test`, `npm run engine:smoke`, `npm run rust:test` pass.

## Out Of Scope

- Editing-condition semantics or expression evaluation.
- New condition UI.
- The boot API fix itself (separate task, prerequisite).

## Notes

- Branch: `fix/conditions-editor-effect`, from `main` after `fix/webview-api-double-acquire` merges.
- The core `buildRows` and `conditions.test.ts` already prove `disabled`/`disabledBy`; this task closes the host-to-page contract and the visual effect.
