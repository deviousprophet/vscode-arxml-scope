# Explicit machines for the pure core logic

## Goal

Audit the two lifecycles that looked like pure-logic flag soup — the copied-row dirty marker and the
edit request outcome — and migrate anything that is genuinely implicit.

## Requirement

### R1. Audit before migrating

- **Copied-row dirty marker** (`src/core/copy/copyDirty.ts:130`, `CopyDirtyStore`). Dirty-ness is
  membership in a per-document `Map<string, CopyRecord[]>`. `record`, `records`, `keys`,
  `applyChange`, `clear` (save) and `forget` (close) are the whole surface, and the file holds no
  boolean or nullable state fields. A transition table here would wrap a `Map` in a table that can
  only repeat what membership already says.
- **Edit request outcome** (`src/host/ecucEdit.ts:47`). `EditPlan = EditPlanOk | EditRefusal` and
  `ApplyResult = { ok: true } | EditRefusal` are already discriminated results, and no state
  survives between them: each call re-scans, re-finds the node and recomputes the region. That is a
  return type, not a lifecycle.
- If the audit holds, both rows become `explicit` in `docs/agents/STATE_MACHINES.md`, each naming the
  structure that makes it true. Their `follow-up` status was an over-listing in the inventory, and
  the correction is the deliverable.

### R2. If the audit does not hold, migrate

- A machine that does carry separable state is moved onto `src/core/stateMachine.ts` with a test
  that fails when a transition is deleted.

## Acceptance criteria

- `docs/agents/STATE_MACHINES.md` no longer marks either machine `follow-up`, and each new status
  names the structure (`set membership`, `discriminated result`) rather than just changing the word.
- An `explicit` verdict is only used where the claim is verifiable in the code at the cited line.
- No production behaviour changes. If no migration is warranted, no production file is touched.
- `npm run check-types`, `npm run lint`, `npm test` pass.

## Non-goals

- Adding a state machine to a pure function result.
- Wrapping `CopyDirtyStore` in a transition table to satisfy the inventory.
