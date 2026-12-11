# Component Spec — DetailsEditor

> Built from `component-template.md`. Owns the Details field editor controls.

## Scope / Trigger

Owns `src/webview/components/detailsEditor/` (`detailsEditor.ts`, `detailsEditor.css`): the value,
short-name and definition-ref controls, the inline refusal reason and the Enter/Escape/Tab model.
The composition root owns the shared draft, the row data and the write.

Boundary rule: live keystrokes and selection requests go through `detailsEditorHost`; the component
never reads `rowById` or posts a provider message.

## Layout

```text
src/webview/components/detailsEditor/
    detailsEditor.ts     input guards + field builders + key handling
    detailsEditor.css    component styles
src/webview/editorMonaco.ts   composition root (host object)
src/test/webview/components/detailsEditor.test.ts
```

## Contract

```typescript
interface DetailsEditorHost {
    getRow(id: string): EcucRow | undefined;
    getSelectedId(): string | undefined;
    isDetailsTab(): boolean;
    showTab(name: string): void;
    showSection(id: string): void;
    renderedItem(id: string): HTMLElement | undefined;
    selectItem(item: HTMLElement): void;
    setSelection(id: string): void;
    postSelect(id: string): void;
    focusRow(id: string): boolean;
    updateInspector(): void;
    /** Route a live Details value into the page's shared draft. */
    previewEdit?(message: { type: 'edit'; nodeId: string; value: string; field?: string }): void;
    commitEdit(message: { type: 'edit'; nodeId: string; value: string; field?: string }): void;
}
export function setDetailsEditorHost(host: DetailsEditorHost): void;
export function resetDetailsEditorState(): void;
export function detailsInputAllowed(type: string, data: string): boolean;
export function detailsValueInput(row: EcucRow, data: InspectorFields): HTMLElement;
export function detailsContainerFields(row: EcucRow, data: InspectorFields): HTMLElement;
export function beginDetailsEdit(rowId: string, field?: string): boolean;
export function handleDetailsEditorMessage(message: EditorProviderToWebview): void;
```

## Rules

- One edit entry per field; the page owns the shared draft, so a re-scan re-seeds each control and
  restores the focused control's caret instead of dropping the text.
- A refusal keeps the typed text, marks `aria-invalid` and writes `/* reason */` beside the field.
- Enter is a no-op, Escape restores the host value, Tab moves to the sibling container field or
  lets focus leave the panel; a valid edit is written after the page's idle pause, and `Ctrl+S`
  flushes it first.
- Details edits enter the same local journal as Monaco edits, so `Ctrl+Z`/`Ctrl+Y` preview the
  previous/next value immediately while the document history catches up.
- Integer/Float insertion guards only reject characters; the shared grammar still validates on the
  `Ctrl+S` flush.
- Boolean parameters use a `select` with `true`/`false`; an indexed enumeration uses a `select`
  with an empty option, its literals and a `<value> (not in definition)` option for an unknown
  value. Other types, and enums without an indexed definition or literals, use a text input with an
  appropriate `inputMode`.
- No inline document editor: the Document surface stays read-only.

## Behaviour

- A flushed rename may renumber the row; the host selection decides the flash target.
- A container shows editable Short name/Definition and no duplicate read-only rows.

## Validation & Error Matrix

Each field's lifecycle is an explicit machine in `detailsEditor.ts` (`detailsFieldMachine`), read
through `core/stateMachine.dispatch`:

```
clean ──edit──▶ draft
  ▲               │
  └───discard─────┘

clean or draft ──refuse──▶ refused ──edit──▶ draft
```

There is no `pending` state: this panel never owns an in-flight write. Edits reach the shared draft
through `host.previewEdit` and the editor page commits them on `Ctrl+S`. `host.commitEdit` stays on
the interface for callers that need it but is not used here.

`Ctrl+S` therefore already saves from a focused Details field, and no commit path is missing. The
binding lives on `document` in the capture phase (`editorMonaco.ts`, `handleSaveShortcut`), so it
runs before this component's own `input` keydown listener can see the chord; it flushes the shared
draft and posts the save. Do not add a second save route here — that would give the page two writers
for one draft. The Details editor is mounted only by the editor page; the diff page has no Details
panel, so its `saveTargetSide` fallback is not a gap in this gesture.

The state is published on the field's `.inspector-row` as `data-field-state` (the state name
verbatim), so a test or an agent can read it instead of inferring it from the error span or the
input value. `renderDetailsFieldState` is the single writer of that attribute, `aria-invalid` and
the inline error text.

| Condition | Behaviour |
|---|---|
| Invalid character typed | `beforeinput` is prevented |
| Host refuses | Input keeps text and focus, error shown inline; state is `refused` |
| Tab with no sibling | Focus leaves the panel; nothing is committed |
| Re-scan while a draft is open | The rebuilt control is seeded from the shared draft and keeps focus/caret |
| Offscreen selected row | Field builders read the row data, never a rendered row |

## Tests Required

`src/test/webview/components/detailsEditor.test.ts`: guards, CSS ownership, callback-only host
access, key model and no `vscode`/`rowById` reads.

`src/test/webview/detailsFieldState.test.ts`: `data-field-state` through real typing, host verdicts,
re-scan survival and container drafts.

`src/test/webview/detailsSaveGesture.test.ts`: the real field input must let a document-capture
`Ctrl+S` through, and must not claim the chord itself when no page listener is present.

`src/test/webview/detailsSaveWiring.test.ts`: the editor page binds `Ctrl+S` on `document` in the
capture phase and reaches `requestSave` without a focus guard; the Details editor is mounted by the
editor page only.

## Anti-patterns

- Calling `vscode.postMessage` or mutating the row model in the component.
- Writing a value attribute into `.value` or editing the Document inline.
- Keeping a second copy of the selected row inside the component.
