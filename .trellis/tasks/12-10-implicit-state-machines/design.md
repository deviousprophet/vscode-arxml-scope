# Design

## The decision

Add one small transition primitive and migrate the highest-value lifecycle onto it. Do not
rewrite the UI layer.

Three options were on the table:

| Option | Why not |
| --- | --- |
| Adopt XState (or a similar library) | Adds a runtime dependency and a statechart vocabulary for lifecycles that have four states each. The bundle already ships a patched Monaco; a second heavyweight concept does not earn its keep. |
| Migrate every machine in one change | Touches the editor, the sidebar, the host maps and the engine supervisor at once. "Without breaking anything" is not achievable at that width, and the review could not attribute a regression to a machine. |
| **One primitive, one proven machine, an honest inventory** | Chosen. The primitive is ~60 lines and testable in isolation. The migrated machine is the one with the most hidden state. The inventory converts "find all of them" into a durable artifact instead of a verbal answer. |

## Why the details editor is the first machine

`detailsEditor.ts` is the only lifecycle where one state has three competing representations:

- `DetailsEdit.pending: boolean` — "is a host write in flight"
- `error.textContent` — "was the last write refused" (`restoreDetailsError` rebuilds this across
  a re-scan by copying the old span's text)
- `input.value !== original` — "is there anything to save"

Nothing in the type system stops `pending === true` while an error is shown, and the render path
has to re-derive the real state on every rebuild. It is also the machine a user touches most
(`npm test` alone has CPANEL/checkbox/refusal paths over it), so the proof is meaningful rather
than cosmetic.

## Boundaries

```
src/core/stateMachine.ts          pure transition table + dispatch, no imports
  ↑ used by
src/webview/components/detailsEditor/detailsEditor.ts   field lifecycle
  ↑ asserted by
src/test/webview/...              data-field-state
```

`src/core` is the only layer both the host and the webview may import, so the primitive lives
there even though this task applies it in the webview only. Putting it under `src/webview` would
force the host machines to either duplicate it or reach sideways later.

## Contract

```ts
export interface Machine<S extends string, E extends string> {
  readonly initial: S;
  readonly states: readonly S[];
  readonly transitions: Readonly<Record<S, Readonly<Partial<Record<E, S>>>>>;
}

export type Transition<S extends string> =
  | { readonly ok: true; readonly state: S }
  | { readonly ok: false; readonly from: S; readonly event: string };

export function dispatch<S extends string, E extends string>(
  machine: Machine<S, E>, state: S, event: E
): Transition<S>;
```

- `dispatch` is total: it returns a value for every input, and never throws when the table has no
  row for that event. A missing row is `{ ok: false }`, which the caller must handle.
- The table is the only place a transition is declared. There is no second `if` chain.
- `states` exists so tests can drive every state without reading the table, and so the inventory
  can be generated from the code rather than retyped.

## Details field machine

```
clean ──edit──▶ draft ──save──▶ pending ──accept──▶ clean
  ▲               │  ▲              │
  │               │  └──refuse──────┘
  └───discard─────┘        ▼
                       refused ──edit──▶ draft
```

- `clean`: `input.value === original`, no error, not pending.
- `draft`: differs from `original`, nothing in flight.
- `pending`: a host write is in flight; the input is locked so the state cannot be edited mid-save.
- `refused`: the host refused; the error span is populated and the draft is preserved.

`data-field-state` carries the state name verbatim.

The one-shot intents become events rather than parallel slots: `move` and `focus` are emitted at
the moment a save is accepted and consumed by the next render, instead of living in module-level
nullable variables whose order against `flashId` is decided by line position.

## Compatibility and rollback

- No persisted shape changes: `SidebarUiState` and the host payloads are untouched.
- No markup geometry changes: one attribute is added to an existing element.
- Rollback is the commit revert. The machine is additive; nothing else reads it.

## Risks

- A webview test may assert the old `pending` field or the exact attribute set of the field row.
  Those tests are updated, which is the one place R5 permits a test edit.
- Deriving `data-field-state` at render time could drift from the machine if a future edit updates
  the attribute by hand. `implement.md` makes the attribute a pure function of the state value.
