# Select enum parameter values from indexed definitions

## Goal

When a parameter's resolved definition is an ECUC enumeration and the workspace index provides its literals, the Details `Value` control should let the user select a literal instead of typing it.

## Requirements

- The selector lives in the **Details panel only**; the Monaco editor keeps its current text editing.
- Show a `<select>` only when all of these hold:
  - the row is a parameter,
  - the resolved definition is an enumeration (`ECUC-ENUMERATION-PARAM-DEF` / `Enumeration`),
  - the workspace index supplied at least one literal.
- Options, in order:
  1. an empty option (`—`, raw value `''`) so an empty/default value can be represented,
  2. every definition literal in the index's order,
  3. when the current value or draft is not a literal and not empty, one `"<value> (not in definition)"` option, selected, so the user sees what the file contains.
- Selecting a literal uses the existing Details draft path: the editor value previews immediately and the normal write-through/save flow persists it. No new protocol or index work.
- Preserve the current draft across a Details rebuild; an unknown draft keeps its `(not in definition)` option.
- If the current value is empty, the empty option stays selected rather than silently choosing the first literal.
- If the definition is not indexed, cannot be resolved, is ambiguous, or has no literals, keep today's text input unchanged.
- Validation stays as it is: a non-literal value remains invalid, and an empty value keeps its current empty/default treatment.
- The control keeps the existing label, `data-field="value"`, keyboard behavior, and accessible name (`Value of <label>`).

## Acceptance Criteria

- [ ] An enum parameter with literals `FAST`, `SLOW` and value `FAST` shows a select with options `—`, `FAST`, `SLOW`; `FAST` is selected.
- [ ] Selecting `SLOW` previews `<VALUE>SLOW</VALUE>` through the normal edit path and saves it through the existing write-through flow.
- [ ] A value `TURBO` not in the literals shows `TURBO (not in definition)` selected; validation still reports it, and choosing a literal replaces it.
- [ ] An empty enum value keeps the `—` option selected.
- [ ] The same row without an indexed definition, with an ambiguous definition, or with an empty literal list keeps the text input.
- [ ] A re-scan/rebuild keeps the selected literal or unknown draft and its option.
- [ ] Unit coverage covers literal, unknown, empty, draft-rebuild and fallback cases, plus the change event reaching `previewEdit`.
- [ ] `npm run check-types`, `npm run lint`, `npm test`, `npm run engine:smoke`, `npm run rust:test` pass.

## Out Of Scope

- Inline Monaco completion or quick-pick for enum values.
- Showing enum literal descriptions.
- Changing validation rules or the workspace index.
- Changing how Boolean/Integer/Float/Text controls work.

## Notes

- `DefinitionInfo` already carries `literals` (`src/core/index/definitions.ts`), and `EcucRow.definition` already carries the resolved definition into the Details panel.
- The work is a Details control change plus tests/docs; no host or engine changes are expected.
