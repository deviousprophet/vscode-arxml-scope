# A1 condition-aware conflicting-copy validation

## Goal

Make cross-file conflicting-copy comparison respect effective conditions so variant differences do not become errors.

## Requirements

- Compute each element effective condition: its own SW-SYSCOND plus ancestors.
- Compare copies only when the effective condition is equal.
- Treat copies with different effective conditions as alternatives and stay silent.
- Do not compare across an unconditional copy and a conditional one; at most information.
- Add the condition to parameter and reference comparison keys.
- Warn only for the same path, definition and condition with different values; keep identical-copy silence.
- Add fixtures: equal condition with different values, different conditions, unconditional versus conditional, inherited parent condition, variants in separate files and one file, and a multi-ECU workspace with different values on every shared path.

## Acceptance Criteria

- [ ] Default severity is warning.
- [ ] Every listed fixture passes.
- [ ] A real multi-ECU/variant run shows no new false errors.
- [ ] Existing validation gates stay green.

## Dependencies / Notes

- Parent: v0.15.0 release.
- Release gate.
- Open decision: separate-file variants, conditional elements, module conditions, or all three.

## Out Of Scope

- A folder-level configuration setting unless real-project evidence requires it.
- Changing the identical-copy silence.
