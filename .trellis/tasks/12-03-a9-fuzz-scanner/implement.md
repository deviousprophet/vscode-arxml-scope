# Implementation — A9 cargo fuzz

1. Add the fuzz crate/target and seed corpus.
2. Run a short local fuzz to prove the target executes.
3. Add the scheduled workflow.
4. Record the triage path.
5. Run `npm run rust:test` and the normal gates.
6. Rollback: remove the workflow; the target can stay.
