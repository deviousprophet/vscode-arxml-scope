# Implementation plan — condition-driven enablement

## 1. Prerequisite

- Start only after `fix/webview-api-double-acquire` is merged.
- Branch `fix/conditions-editor-effect` from latest `main`.
- Reopen `H:\workspace\sample\arxml\all-cases.arxml` in the Debug Host and confirm the editor now renders content.

## 2. Reproduce the condition effect

- Identify a module/container/parameter with a system condition in the sample.
- Set a condition value in the Conditions tab and observe the row treatment.
- Capture the sent `conditions` entries and the resulting document/rows if it still fails.

## 3. Host regression

- Extend `src/test/extension/uxConditions.test.ts` provider wiring:
  - send a disabling condition entry;
  - assert the pushed `document` has the expected row(s) `disabled` and descendants `disabledBy: 'ancestor'`;
  - send an enabling entry and assert it clears.

## 4. Page proof

- Use the `editor-syscond` preview state; assert the disabled rows carry `arxml-disabled`.
- If interactive preview is available, change the condition and assert the decoration count follows.
- If the route still fails, follow the design checklist and fix only the first failing step.

## 5. Docs / spec

- Update `element/details` or editor lifecycle wording only if the condition effect was not documented.
- Add a changelog Fixed entry if the visible behavior was regressed.

## 6. Gates

1. `npm run check-types`
2. `npm run lint`
3. `npm test`
4. `npm run engine:smoke`
5. `npm run rust:test`

## Rollback

- The likely change is test-only or a small page refresh; reverting leaves the existing route intact.
