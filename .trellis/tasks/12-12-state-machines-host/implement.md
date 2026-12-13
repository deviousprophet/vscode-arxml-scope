# Implement

## 1. Audit

- [x] Read all four state surfaces; three are owned elsewhere and are recorded `explicit`.

## 2. Engine transition table

- [x] `engineHealth.ts`: `engineProcessMachine`, event = target state, `disposed` terminal except for
      itself.
- [x] `engineSupervisor.ts`: `setState` dispatches first and returns on a refused transition.
- [x] `src/test/extension/engineProcessMachine.test.ts`: declared states match the table; the eleven
      paths the supervisor walks are legal; `disposed` refuses every other state while a repeated
      close stays legal; `failed -> running` is refused; self-transitions are legal.

## 3. Inventory

- [x] Engine row `migrated`; sidebar chrome, panel registry and diff panel `explicit`, each naming
      its structure. No `follow-up` rows remain.

## 4. Verification

- [x] `npm run check-types` — 0 errors.
- [x] engine machine suite — 5 passing.
- [x] `npm run lint`, `npm test`, `npm run engine:smoke` on the full tree.

## Rollback points

After the audit (no code touched), and after the table lands (`setState` is the only call-site change).
