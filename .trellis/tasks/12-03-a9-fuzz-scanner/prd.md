# A9 cargo fuzz for scanner and tokenizer

## Goal

Find scanner/tokenizer panics on hostile input without slowing the normal test gate.

## Requirements

- Add a cargo fuzz target for the scanner/tokenizer.
- Keep a seed corpus and a reproducible crash workflow.
- Schedule the job in CI.
- Triage and fix crashes in follow-ups.

## Acceptance Criteria

- [ ] The fuzz job runs on a schedule and is not in the normal test gate.
- [ ] Crashes are reproducible from the corpus.
- [ ] The initial corpus is checked in.

## Dependencies / Notes

- Parent: v0.15.0 release.

## Out Of Scope

- Fuzzing the whole engine protocol.
- A blocking per-PR fuzz run.
