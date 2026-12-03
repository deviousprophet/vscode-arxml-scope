# Design — A1 condition-aware conflicting-copy validation

## Current path

`src/core/validation/validate.ts` compares copies by path and definition. `isVariantAlternative` only silences groups whose copies all have distinct non-empty conditions. The index element comes from `src/core/index/indexModel.ts` / `workspaceIndex.ts`.

## Effective condition

- Compute the condition from the element's own `SW-SYSCOND` and its ancestors.
- Normalize to a stable key (text plus ordered symbols) and keep the raw text for messages.
- Store the effective condition on the index element or in a lookup built beside the workspace index.

## Comparison

- Key: path + definition ref + effective condition.
- Same key with different values: `warning` by default.
- Different effective conditions: alternatives; silent.
- Unconditional versus conditional: at most `information`; never a conflict.
- Identical values: silent.

## Fixtures

Add multi-file fixtures for equal condition/different values, different conditions, unconditional versus conditional, inherited parent condition, variants in one file, variants in separate files, and a multi-ECU all-shared-different-values workspace.

## Tradeoffs

Condition-aware keys can fragment copies; the warning default is intentional until real-project evidence supports an error. A folder-level variant setting stays out unless the evidence requires it.

## Compatibility

Keep the existing rule toggles and identical-copy silence. The diagnostic shape and severity mapping stay in `src/core/validation/types.ts`.
