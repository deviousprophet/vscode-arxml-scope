# Make implicit state machines explicit

## Goal

Every lifecycle in this extension is currently a bag of booleans, nullable slots and
parallel maps that the render path reconstructs each time. That works, but it leaks: the
same state has more than one source of truth, illegal combinations are representable, and
neither a test nor an agent can ask "what state is this row in?".

Find all of them, pick the one that pays back most, and give the codebase a single explicit
transition primitive plus a written inventory the rest can be migrated onto later.

## Requirements

### R1. Inventory every implicit machine

- Produce `docs/agents/STATE_MACHINES.md`: one table of every lifecycle the app models today,
  each with its file:line evidence, its states, the owner that should hold it, and whether this
  task migrated it or left it as a recorded follow-up.
- A machine qualifies when a lifecycle is encoded as separable flags, nullable one-shot slots,
  parallel maps, or a named union whose transitions live in scattered `setState` calls.
- The inventory is the answer to "find all of them". It is a deliverable, not a by-product.

### R2. One explicit transition primitive

- Add `src/core/stateMachine.ts`: a pure, dependency-free helper that takes a transition table
  and returns the next state, or a discriminated `IllegalTransition` value naming the state and
  the event.
- Illegal transitions must be observable, never silently ignored: the result carries what was
  attempted.
- No runtime dependency, no framework, no codegen. It must stay small enough to read in one pass.
- Host and webview both live above `src/core`, so the primitive belongs there and not in either.

### R3. Migrate the details-editor field lifecycle

- Replace the field edit state in `src/webview/components/detailsEditor/detailsEditor.ts` with
  the primitive: a field is `clean`, `draft` or `refused`, and the transitions are `edit`,
  `refuse`, `discard`.
- Do not model a `pending` state. The panel never owns an in-flight write: edits reach the
  document through `host.previewEdit` into the shared draft, and the editor page's Ctrl+S writes
  it. The removed `DetailsEdit.pending` flag was only ever assigned `false`, so a `pending` state
  is one the app cannot enter.
- The one-shot intents (`pendingMove`, `pendingFieldFocus`, `flashId`) turned out to be write-only
  nullable slots with no producer that ever set them. Delete them rather than fold them into the
  machine; deleting them must change no observable behaviour.
- Refusal that survives a re-scan must still survive, and cancel must still restore the value.

### R4. Make the state observable

- The details field carries a `data-field-state` attribute with the machine's state name, so a
  webview test can assert it directly instead of inferring it from two other signals.
- Same reason an agent needs it: the DOM is the only interface the webview exposes to the host
  and to any driver outside the test suite.

### R5. No behaviour change

- The existing suite must keep passing unmodified except where a test asserts the removed
  `pending` flag or provides a removed host hook.
- Editor geometry, copy, keyboard behaviour, focus order and persistence format are unchanged.

## Non-goals

- Migrating the engine supervisor, the sidebar chrome, the host panel maps or the diff session in
  this task. They go into the inventory with a follow-up marker.
- Introducing a state-machine library, a reducer framework, devtools, or a serialized state format.
- Any redesign of the Details panel or the sidebar.

## Acceptance criteria

- `npm test` passes, including new unit tests that cover every legal transition, an illegal
  transition on every state, and exhaustive handling of the state union.
- `src/webview/components/detailsEditor/detailsEditor.ts` no longer carries `pending` as its own
  field of truth for a field's lifecycle.
- `data-field-state` is asserted in a webview test for `clean`, `draft` and `refused` through real
  interactions.
- `docs/agents/STATE_MACHINES.md` lists every machine found, and each row's follow-up status is
  either "migrated in this task" or an explicit remaining target.
- `npm run check-types`, `npm run lint`, `npm test`, `npm run engine:smoke`, `npm run rust:test`
  all pass.
