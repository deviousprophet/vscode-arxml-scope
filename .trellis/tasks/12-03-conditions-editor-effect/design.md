# Design — condition changes to visible editor enablement

## Current owners

- **Conditions panel** (`src/webview/components/sidebar/conditionsPanel`): owns the entries and sends `{ type: 'conditions', entries }` via `setConditionsCallback`.
- **Host provider** (`handleConditions`): normalizes entries, stores `conditionEntries`, then `session.push()`.
- **Row builder** (`buildRows` with `RowBuildOptions.conditions`): sets `disabled` and `disabledBy` on the condition-bearing row and descendants.
- **Monaco page**: `applyRows` → `refreshRows` → `setConditionRows`, `applyDisabledCount`, `applyDecorations`; `appendDisabledDecorations` paints `arxml-disabled`.
- **Details**: `inspectorFields` exposes the condition state.

The route exists; the boot regression prevents step 1 from reaching the host. This task verifies and locks the route after the boot fix.

## Dependency

`12-03-webview-api-double-acquire` must land first. Without a live `postToHost`, the Conditions callback throws and no host rebuild occurs.

## Verification design

### Host seam

Extend the existing provider wiring test (`uxConditions.test.ts`) to assert that a condition message produces a `document` push whose affected rows have `disabled: true` and whose descendants have `disabledBy: 'ancestor'`, then a subsequent enabling value clears them.

### Page seam

Use the seeded `editor-syscond` preview state and add an audit/assertion for `.arxml-disabled` rows. If a disposable page harness is available, drive a condition value and assert the decoration count changes; otherwise the provider test plus preview audit is the required proof.

### Failure checklist if the route still fails after boot

1. Does the panel callback send `conditions` with the expected entries? (message recorder)
2. Does `handleConditions` call `session.push()` for this session?
3. Does the pushed `document` contain `disabled` rows? (stub message)
4. Does the page accept the revision and call `refreshRows`?
5. Does `appendDisabledDecorations` see `row.disabled` and add the decoration?
6. Is the CSS class still `arxml-disabled` and visible with the current theme?

Fix the first failing step only.

## Compatibility

- No protocol change is expected; the existing `conditions` and `document` messages carry the data.
- No index/engine change.
- The visual treatment stays the existing `arxml-disabled` opacity to avoid a second design language.

## Verification shape

- Host: condition message → rebuilt disabled rows → enabling message → cleared.
- Page: `editor-syscond` shows `.arxml-disabled`; a driven change updates it.
- Full gates after the focused suites.
