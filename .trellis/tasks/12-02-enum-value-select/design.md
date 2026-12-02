# Design — indexed enum value selector

## Data already available

- `DefinitionInfo.literals?: string[]` is populated by `indexBuilder.ts` from `ECUC-ENUMERATION-PARAM-DEF` literals.
- `EcucRow.definition` carries the resolved `DefinitionInfo` into the Details model.
- `inspectorFields(row)` exposes that definition as `InspectorFields.definition`, and `detailsValueInput(row, data, draft)` receives it as `data`.
- The Details component already renders a `<select>` for Boolean values and routes both `input` and `change` through the shared draft/preview path.

No host, engine, protocol or index change is needed for this task.

## Control selection

Add one `detailsValueControl` decision:

```ts
type ValueControl = 'text' | 'boolean' | 'enum';

function detailsValueControl(row, data): ValueControl {
  if (isBooleanValueInput(type, row.value)) return 'boolean';
  return enumLiterals(data) === undefined ? 'text' : 'enum';
}

function enumLiterals(data): string[] | undefined {
  const definition = data.definition;
  if (definition?.kind !== 'ECUC-ENUMERATION-PARAM-DEF' &&
      definition?.type !== 'Enumeration') return undefined;
  return definition.literals?.length ? definition.literals : undefined;
}
```

- `data.definition` is absent when the workspace is not indexed, the definition is ambiguous, or it failed to resolve; the control stays `text`.
- `literals.length === 0` also stays `text`, so an unindexed enum is never shown as an empty select.

## Options

For `enum`, build options from the effective value (`draft ?? original`):

1. `—` with value `''`, selected when the effective value is empty.
2. Every literal in `definition.literals` order.
3. If the effective value is non-empty and not in the literals, one option with that exact value and label `<value> (not in definition)`, selected.

Deduplicate duplicate literals while preserving order. The empty option is always present so an empty/default value is never silently replaced by the first literal.

`detailsValueDraft` for `enum` returns the draft when defined (including an unknown value), otherwise the original. `detailsValueOriginal` remains the raw row value.

## Rebuild and external sync

- Build the options from the effective value so a draft/unknown value survives a Details rebuild.
- `detailsValueAttributes` adds `data-value-mode="enum"` to the select.
- `syncDetailsField` for an enum select: if the incoming value has no option, add/update the `<value> (not in definition)` option before selecting it. Boolean keeps its existing “reject values outside true/false” behavior. Text still writes the value directly.
- Selecting an option fires the existing `change` listener → `previewEdit` → editor preview → write-through/save.
- `beforeinput` guards remain input-only; a select does not emit them.

## Accessibility and styling

- The select keeps `class="details-value"`, `data-field="value"`, `aria-label="Value of <label>"`, and the existing inline error slot.
- Native select keyboard behavior is used; `Enter`/`Escape` handling stays in `detailsRegisterKeydown`.
- No CSS change is expected because the Boolean select already uses `.details-value`.

## Tradeoffs / risks

- A select cannot represent an arbitrary unknown value, hence the explicit unknown option rather than a free-text fallback.
- If the definition/literals change after a re-index, the next row refresh rebuilds the control; the old selected literal may become the unknown option until then.
- An enum definition with no literals is indistinguishable from an unindexed definition from the UI's perspective; both keep the text input, which is the safe fallback.
- The selector is Details-only; inline Monaco editing and completion are unchanged.

## Verification shape

- Component tests for literal/unknown/empty/draft/fallback and the change event.
- Existing Boolean/Integer/Float/Text tests stay green.
- No extension integration test is required because no protocol or host path changes; the existing write-through tests cover the resulting edit.
- `check-types`, `lint`, `test`, `engine:smoke`, `rust:test` before handoff.
