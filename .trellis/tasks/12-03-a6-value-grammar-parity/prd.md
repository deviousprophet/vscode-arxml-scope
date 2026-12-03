# A6 shared value grammar parity

## Goal

End the Rust/TypeScript value-grammar divergence with one proven grammar for edit and validation.

## Requirements

- Choose a shared golden table or an engine validate request.
- Decide one boolean and one float grammar for edit and validation.
- Add the golden cases to both Rust and TypeScript.
- Prove both paths accept and refuse the same values.
- Document the chosen contract.

## Acceptance Criteria

- [ ] The golden table passes in both languages or the engine validate path replaces the TS copy.
- [ ] Boolean and float cases are identical in both paths.
- [ ] No divergence remains in the covered grammar.

## Dependencies / Notes

- Parent: v0.15.0 release.
- Open decision: golden table first versus engine validate request.

## Out Of Scope

- A full Rust validation port; that is v0.17.0.
