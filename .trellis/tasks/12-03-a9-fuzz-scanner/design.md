# Design — A9 cargo fuzz

## Scope

A `cargo fuzz` target for the scanner/tokenizer in `rust/arxml-core`, a seed corpus, and a scheduled CI job. The normal test gate stays fast.

## Shape

- `rust/fuzz` crate with `fuzz_targets/scan.rs`.
- Corpus under `rust/fuzz/corpus/scan/` with small ARXML and malformed inputs.
- Workflow: scheduled/dispatch, short run, upload crashes.
- Triage crashes in follow-ups; do not block every PR.

## Tradeoffs

Fuzzing is probabilistic; the seed corpus and a bounded run are the useful part. Do not fuzz the whole engine protocol here.
