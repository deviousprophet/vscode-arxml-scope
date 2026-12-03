# Render condition-disabled ECUC rows and align the Conditions value column

## Goal

A false `SW-SYSCOND` must visibly disable the affected row and its descendants in the Monaco editor, and the Conditions panel must keep the committed value and the `unknown` state in the same column.

## Context

`all-cases.arxml` has:

```text
SyscRefInline "SyscRefInline" [(ENABLE_SC == 1)]
{
    Value = 9
}
```

With `ENABLE_SC = 0` in the Conditions tab, `SyscRefInline` and `Value` must render as disabled. Today they do not change. The host row model already resolves this case when tested directly, so the gap is in the rendered page (message round trip, decoration, or style).

## Requirements

- A false condition disables the row itself and every descendant, with a visible dimmed style.
- A true condition clears the disabled style immediately.
- Container conditions and parameter conditions both work.
- The Conditions panel keeps the value/state column aligned:
  - a committed value (`0`, `1`, `true`, text) and the `unknown` state occupy the same horizontal position and width;
  - entering edit mode does not shift the name, equals or value columns;
  - the actions column stays reserved for edit/remove or save/cancel.
- Do not change condition parsing, evaluation, or the persisted entry protocol.
- Preserve discovery, drafts, Clear values, Remove, Save/Cancel and the condition count badge.

## Acceptance Criteria

- [ ] Opening `all-cases.arxml`, setting `ENABLE_SC = 0`, and selecting `SyscRefInline` shows the header and `Value` visibly dimmed.
- [ ] Setting `ENABLE_SC = 1` restores the normal style without reopening the editor.
- [ ] The disabled style is present on the container and its descendants, not only on a parameter.
- [ ] A committed value and an `unknown` state align in the same column in the Conditions panel.
- [ ] The Conditions panel still passes its discovery, draft, Clear, Remove, Save and Cancel tests.
- [ ] A regression test proves the rendered disabled state, not only the host row flag.
- [ ] `npm run check-types`, `npm run lint`, `npm test`, `npm run engine:smoke`, `npm run rust:test` pass.

## Out Of Scope

- Changing SW-SYSCOND grammar or evaluation.
- Persisting values differently.
- Redesigning the Conditions panel beyond the value-column alignment.
