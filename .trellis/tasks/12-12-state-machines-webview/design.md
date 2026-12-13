# Design

## The decision

Audit all five before converting any. One was a real machine; four were already carried by a
structure that cannot disagree with itself. Converting those four would have been churn on
`any`-typed DOM code.

| Machine | Verdict | Why |
| --- | --- | --- |
| Conditions panel row editor | **migrated** | `editingConditionRow` (one nullable row) plus the row's `data-editing` and `data-new` attributes encoded three states — idle, editing existing, adding new — across two representations. They could disagree: a non-null slot with `data-editing="false"` was representable. |
| Search bar | explicit | `SearchBarState` is an interface of *setters*, not stored flags. `renderSearchCount` repaints busy/clear/navigation/count from query, matches and index, so the chrome is a pure function of one source. |
| Editor find widget | explicit | `FindControllerState` mirrors Monaco's own find controller, which owns the widget. A parallel machine here would create a second truth for the same widget. |
| Diff find | explicit | `DiffFindState` is the controller's `getState()` snapshot — same ownership. The `diffFind*` maps are request bookkeeping keyed by id, not a lifecycle. |
| Row context menu | explicit | `menuNodeId` is the only lifecycle variable: closed iff undefined. `rowMenu` is the mounted element, not state. |

## The conditions draft

```ts
type ConditionDraft =
  | { readonly state: 'idle' }
  | { readonly state: 'open'; readonly row: HTMLElement; readonly kind: 'new' | 'existing' };
```

- `kind` replaces reading `data-new` as a *decision* (`focusExistingConditionDraft` needs to know
  whether the open draft is an unpublished new row or an edit of an existing one).
- `data-new` and `data-editing` stay on the element because they drive markup and styling — they
  are the render channel, not the decision state, the same split the details field uses with
  `data-field-state`.
- `draftRow()` and `isDraftRow(row)` are the only readers, so "at most one draft" is expressed once
  instead of in five comparisons against a nullable slot.

## Why no transition table

`core/stateMachine.dispatch` is a **context-free** table: it maps `(state, event)` to a state name
and carries no payload. This lifecycle must carry the row it is editing, so the transition table
would have to store the row outside the machine and re-associate it — a second source of truth for
exactly the thing being made explicit.

The discriminated union is the explicit form here: the compiler narrows `row` and `kind` together,
and `structuredClone`-style drift is impossible. `assertNever` is used where a switch would
otherwise fall through. This is reported rather than forking the primitive with a context variant;
if a third payload-carrying machine appears, that is the moment to extend `Machine` deliberately.

## Compatibility and rollback

- No markup, styling, copy or protocol change: the same attributes are written, the same classes
  render.
- All 11 existing `conditionsPanel` tests pass unmodified, including "one draft at a time",
  CPANEL-02 (Clear keeps a typed draft) and CPANEL-03 (entry cap).
- Rollback is the commit revert; the union is module-local.

## Risks

- `data-new` is still read inside `conditionEditorInput` to choose which input exists. That is
  markup selection for a row that may not be a draft, so it stays reading the element.
- The module is `any`-typed in places; the union narrows only where the draft is consulted.
