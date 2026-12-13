# Implicit state machines

Every lifecycle this audit found, where the state actually lives, and who
should own it. The point of this file is to stop the answer to "where is that
state machine?" from being a verbal one.

This is a survey, not a proof of completeness: a lifecycle is listed when reading the code found it
spread over separable flags. If you add state to a surface that is not listed here, add the row.

The only transition primitive is `src/core/stateMachine.ts`: a pure table plus
`dispatch(table, state, event)`, which is total — an edge the table does not
declare returns `{ ok: false, from, event }` instead of throwing. It has no
imports, so both the host and the webview may use it.

Status is `migrated` when the states, the events and the transitions are declared
in one table that the effects are driven from, `follow-up` when the state is
still spread across variables, DOM attributes or if-chains, `explicit` when the
lifecycle is already carried by a data structure that cannot disagree with
itself, and `removed` when this file's own audit found the lifecycle had no
producer and it was deleted rather than modelled.

| Machine | Evidence | States | Owner that should hold it | Status |
| --- | --- | --- | --- | --- |
| Details field lifecycle | `src/webview/components/detailsEditor/detailsEditor.ts` — `detailsFieldMachine` | `clean`, `draft`, `refused` | `detailsEditor.ts`, table read through `core/stateMachine.dispatch` | migrated |
| Details post-save intents (move to the next parameter, focus a field, flash the row) | `src/webview/components/detailsEditor/detailsEditor.ts` — was `pendingMove` / `pendingFieldFocus` / `flashId` | none of their own: three nullable slots whose nine assignment sites all wrote `null` | deleted; the consumer chain was a no-op, and `focusAdjacentParameter` went with it | removed |
| Sidebar chrome | `src/webview/components/sidebar/sidebar.ts:49` — `SidebarUiState` | `tab`, section, `visible`, widths, pane sizes | `sidebar.ts` | explicit — a persisted settings record, not a lifecycle; the shape is the state and must not change |
| Search bar | `src/webview/render/searchState.ts:13` — `SearchBarState` | query, matches, index, mode | `render/searchState.ts` | explicit — the chrome is a pure function of query/matches/index |
| Editor find widget | `src/webview/monaco/findBridge.ts:23` — `FindControllerState` | open, query, matches, current | `monaco/findBridge.ts` | explicit — mirrors Monaco's controller; the widget owns that state |
| Diff find | `src/webview/diffMonaco.ts:86` — `DiffFindState` | snapshot returned by the controller's `getState()` | `diffMonaco.ts` | explicit — same Monaco-owned snapshot; the maps are request bookkeeping keyed by id |
| Conditions panel row editor | `src/webview/components/sidebar/conditionsPanel/conditionsPanel.ts:88` — `conditionDraft` union | `idle`, `open` with `kind: new | existing` | `conditionsPanel.ts` | migrated |
| Row context menu | `src/webview/components/contextMenu/contextMenu.ts:34` — `menuNodeId` | closed, open for a row | `components/contextMenu/contextMenu.ts` | explicit — closed iff `menuNodeId` is undefined; `rowMenu` is the mounted element |
| Engine process health | `src/host/engine/engineHealth.ts:8` — `EngineProcessState`, `engineProcessMachine` | `starting`, `running`, `restarting`, `failed`, `disposed` | `host/engine/engineSupervisor.ts:803` (`setState`) | migrated |
| Host panel registry | `src/host/ecucCustomEditorProvider.ts:198` — `panels`, `selections`, `pending` | open, hidden, disposed, per document | `ecucCustomEditorProvider.ts` | explicit — panel presence is the state; the three maps are a clump to collapse later, not a lifecycle |
| Diff panel session | `src/host/diffPanel.ts:473` — `DiffPanel`; save verdict is `DiffSaveOutcome` at `src/host/diffPanel.ts:239` | idle, loading, ready, saving, closed; per side `saved` / `clean` / `missing` / `refused` | `host/diffPanel.ts` | explicit — VS Code owns the panel lifecycle via `onDidDispose`; the verdict is already a union |
| Copied-row dirty marker | `src/core/copy/copyDirty.ts:130` — `CopyDirtyStore`, bound in `src/host/copyDirty.ts:12` | clean, copied-dirty, saved | `core/copy/copyDirty.ts` | explicit — dirty is set membership, not flags |
| Edit request → applied or refused | `src/host/ecucEdit.ts:47` — `EditPlan`, `ApplyResult` | planned, applied, refused | `core` edit planner | explicit — already a discriminated result, not a lifecycle |

## Details field machine

```
clean ──edit──▶ draft
  ▲               │
  └───discard─────┘

clean or draft ──refuse──▶ refused ──edit──▶ draft
```

| From | `edit` | `discard` | `refuse` |
| --- | --- | --- | --- |
| `clean` | `draft` | `clean` | `refused` |
| `draft` | `draft` | `clean` | `refused` |
| `refused` | `draft` | `clean` | `refused` |

Notes on the edges the diagram does not draw:

- `refuse` is legal from `clean` because the host can refuse a value it re-scanned
  in, before the user typed anything.
- `discard` also covers "the text is back at the host-accepted value", which is
  how a control returns to `clean` without a key press.

There is no `pending` state. The panel has no save command of its own — Ctrl+S
belongs to the editor page, and `host.commitEdit` is deliberately never called
from the details module (it exists so the tests can prove Enter does not commit).
A state nothing can enter is not modelled.

`data-field-state` on the field row is the machine state, written verbatim, so a
test or a screen reader can read the state instead of inferring it from the error
span and the input value.
