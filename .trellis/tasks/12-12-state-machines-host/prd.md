# Explicit machines for the cross-layer lifecycle state

## Goal

Close the last four rows of `docs/agents/STATE_MACHINES.md`: engine process health, host panel
registry, diff panel session and sidebar chrome.

## Requirements

### R1. Audit before migrating

- Each of the four is either migrated onto `src/core/stateMachine.ts` or recorded `explicit` with the
  structure that makes the claim checkable. No row may stay `follow-up`.

### R2. The engine's transitions become enforceable

- `EngineProcessState` is already a named union, but eight `setState` call sites applied transitions
  with nothing checking legality: `disposed` could be revived and `failed` could jump straight to
  `running`. Declare the legal table and route `setState` through `dispatch`.
- An undeclared transition must leave the state unchanged. It must not throw: the supervisor runs on
  the extension-host path, and a status transition is not a reason to break it.

### R3. Behaviour is preserved

- The supervisor's existing paths stay legal: first spawn, restart after failure, retry exhaustion,
  and shutdown.
- A repeated `close()` must still be a no-op rather than a refusal, because `close()` already guards
  on `this.disposed` and the observable notify behaviour must not change.

### R4. The persisted sidebar shape does not change

- `SidebarUiState` is a settings record persisted through `vscode.setState`. It is not a lifecycle and
  must not be reshaped to satisfy the inventory.

## Acceptance criteria

- `docs/agents/STATE_MACHINES.md` has no `follow-up` row, and the engine row reads `migrated`.
- A test covers the legal paths the supervisor walks, `disposed` as terminal for every other state,
  and `failed -> running` refused without a restart.
- `npm run check-types`, `npm run lint`, `npm test`, `npm run engine:smoke` pass.

## Non-goals

- Collapsing the `panels` / `selections` / `pending` maps into one record. That is a data-clump
  cleanup, recorded in the inventory, not a state machine.
- Booting an extension host in tests.
