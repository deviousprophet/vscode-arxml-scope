# Design — disabled rows and value-column alignment

## Render path

```text
Conditions panel commit
  → onConditionsChange(entries)
  → postToHost({ type: 'conditions', entries })
  → host.handleConditions
  → parseConditionEntries + session.push()
  → webview { type: 'document', document.rows }
  → applyRows → rebuildRows → applyDecorations
  → wholeLineDecoration(lineOf(row.id), 'arxml-disabled')
  → CSS `.monaco-editor .arxml-disabled { opacity: .55 }`
```

Verified so far:

- `buildRows` marks `SyscRefInline` and `Value` `disabled` for `ENABLE_SC = 0` on `all-cases.arxml`.
- `buildSyntheticDocument` maps the container to its header line and the child to its value line.
- The provider test proves `handleConditions` pushes rebuilt rows for a parameter condition.
- The page tests prove Save sends exactly one `conditions` message.
- The CSS rule exists in `src/webview/monaco/monaco.css`.

The gap is therefore runtime-only. Do not change the model first; reproduce the rendered page and fix the first failing link.

## Diagnosis

1. Add a preview state with a disabled row (`SelfOff` or `SyscRefInline`) and inspect:
   - is a `.arxml-disabled` line present?
   - what is the computed opacity?
   - is the class on the header/value line or the brace line?
2. If the class is absent, check the page→host round trip in the real webview: the `conditions` message, the host push, and `applyRows`.
3. If the class is present but the line is not dimmed, check CSS specificity against `.arxml-selected`, `.arxml-subtree` and Monaco's own line classes; the selected line must still dim.
4. If the host push is missing, add a provider round-trip test with a container condition (`SyscRefInline` style), not only a parameter.

## Value-column alignment

Current row shape:

- `.condition-value` (18ch) holds the committed value text.
- `.condition-actions` (100px) holds the `unknown` state and the edit/remove buttons.

So `unknown` sits in the action column while `0` sits in the value column; that is the shift.

Change the row to one stable value slot:

```text
name | = | value-slot | actions
              ├─ value text when committed
              └─ unknown state when empty
```

- Always render the value slot, even when empty.
- Move the `unknown` state into the value slot (or a shared value/state wrapper).
- Keep only edit/remove or save/cancel in the actions column.
- Keep the 18ch value width and the reserved action column so edit mode does not shift anything.
- Update `updateConditionRowState`, the row renderer, and the panel tests that query `.condition-state`.

## Compatibility

- No change to `parseConditionEntries`, `evaluateSyscond`, `buildRows` or the wire protocol unless diagnosis proves a defect.
- Panel discovery, drafts, Clear, Remove, Save/Cancel and the count badge stay as they are.
- The disabled style is additive and theme-driven.

## Tests

- Preview/DOM: `.arxml-disabled` is present on the container and child lines; computed opacity is below 1.
- Provider: a container condition disables the container and its descendant.
- Panel: committed value and `unknown` state have the same horizontal geometry; edit mode does not move the name/equals/value columns.
- Existing condition, editor, preview and full gates.
