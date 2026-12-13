# Design

## The decision

One of the four is a real machine; three are not.

| Machine | Verdict | Why |
| --- | --- | --- |
| Engine process health | **migrated** | The union existed but the transitions did not: eight `setState` calls applied whatever they were given, so `disposed -> running` and `failed -> running` were representable and would have been applied. |
| Sidebar chrome | explicit | `SidebarUiState` is a persisted settings record. Its shape *is* the state, it survives a webview reload, and a transition table would duplicate `vscode.setState` rather than own anything. |
| Host panel registry | explicit | Panel presence is the lifecycle and it is VS Code's (`onDidDispose`). `selections` and `pending` are values attached to a document key; three parallel maps is a data clump worth collapsing, but that is a registry cleanup, not a machine. |
| Diff panel session | explicit | VS Code owns the panel lifecycle, and the save verdict is already `DiffSaveOutcome = 'saved' \| 'clean' \| 'missing' \| 'refused'`. A parallel machine would double-track both. |

## The engine table

The event is the **target state**, so a call site reads as "move to running" and the existing
`setState('running')` callers keep their shape.

```
starting   -> starting running restarting failed disposed
running    ->          running restarting failed disposed
restarting -> starting running restarting failed disposed
failed     ->                   failed restarting disposed
disposed   -> disposed
```

`failed -> starting` is deliberately absent: the invariant this change buys is that a process which
used up its retries cannot become `running` without going through `restarting` first.

`disposed -> disposed` stays legal so a second `close()` is a no-op instead of a refused transition.
The first draft of this table made `disposed` refuse every event including itself, which would have
changed the notify behaviour of a double close — caught by the test before it shipped.

## Contract

```ts
// engineHealth.ts — pure, no vscode import
export const engineProcessMachine: Machine<EngineProcessState, EngineProcessState>

// engineSupervisor.ts
private setState(state: EngineProcessState, error?: string): void {
  const next = dispatch(engineProcessMachine, this.state, state);
  if (!next.ok) return;        // undeclared transition: keep the current state
  ...
}
```

Refusal is observable through `dispatch`'s `{ ok: false, from, event }`, which the test asserts
directly. At runtime it is deliberately quiet: the supervisor sits on the extension-host path, and a
status transition is not worth throwing into it.

## Compatibility and rollback

- Every path the supervisor actually walks is listed as legal and covered by a test.
- No protocol, persisted shape or user-visible copy changes.
- Rollback is the commit revert; the table is additive and the only call-site change is inside
  `setState`.

## Risks

- A future call site that relies on an undeclared transition would now be silently ignored instead of
  applied. The table is exhaustive for today's eight sites, and the test that walks them is what keeps
  that true.
