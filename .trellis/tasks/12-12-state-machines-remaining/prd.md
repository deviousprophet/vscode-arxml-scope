# Make the remaining implicit state machines explicit

## Goal

`docs/agents/STATE_MACHINES.md` lists every lifecycle the extension models and marks most as
`follow-up`. This parent carries the requirement set, the split, and the cross-child acceptance
that finishes that list.

## Requirements

### R1. Every listed machine ends in a stated state

Each row of `STATE_MACHINES.md` must end as one of `migrated`, `explicit` or `removed`, with the
reason recorded. A row may not stay `follow-up` at the end of the parent.

### R2. `explicit` is a real verdict, not a rename

A machine may be marked `explicit` only when its lifecycle is already carried by a structure that
cannot disagree with itself — set membership, a discriminated result, or an existing transition
table. It must not be used to avoid work: the entry must name the structure that makes it true.

### R3. No behaviour change in any child

Editor geometry, copy, keyboard behaviour, persistence format and protocol messages are unchanged
unless that child's PRD names the change and why.

### R4. The primitive is reused, not re-invented

Children use `src/core/stateMachine.ts` (`Machine`, `dispatch`, `assertNever`) rather than adding a
local helper. A child that finds the primitive insufficient reports that instead of forking it.

## Split

| Child | Risk class | Machines |
| --- | --- | --- |
| `state-machines-core` | pure logic | copied-row dirty marker, edit request outcome |
| `state-machines-webview` | webview UI | conditions row editor, row context menu, search bar, editor find, diff find |
| `state-machines-host` | cross-layer lifecycle | engine process health, host panel registry, diff panel session, sidebar chrome |

Children run in that order. `state-machines-host` is last because it owns the one persisted shape
(`SidebarUiState`) that must not change.

## Cross-child acceptance

- `docs/agents/STATE_MACHINES.md` has no `follow-up` row left, and every `explicit` row names its
  structure.
- Each migrated machine has a test that fails when a transition is deleted, and the illegal-transition
  path is observable rather than silent.
- `npm run check-types`, `npm run lint`, `npm test`, `npm run engine:smoke`, `npm run rust:test` pass.
- `fallow` reports no finding naming a changed file.

## Non-goals

- The 96 pre-existing repo-wide fallow dead-code findings. Explicitly out of scope.
- Booting any page entry in jsdom.
- Changing the sidebar persistence shape.
