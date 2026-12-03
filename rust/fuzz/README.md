# Fuzzing `arxml-core`

`cargo-fuzz` target for the ECUC scanner/tokenizer. It is deliberately outside
the normal test gate: the workspace at `rust/Cargo.toml` does not include this
crate, so `cargo test --workspace` never builds libFuzzer.

## Setup (once)

```sh
cargo install cargo-fuzz --locked
rustup toolchain install nightly
```

`cargo-fuzz` needs a nightly toolchain for its sanitizer build. The repository
pins stable in `rust-toolchain.toml`, so select nightly explicitly with `+nightly`.

## Run

From `rust/`:

```sh
cargo +nightly fuzz run scan -- -max_total_time=300
```

Or with the checked-in seed corpus only (no mutation), which is a fast smoke run:

```sh
cargo +nightly fuzz run scan -- -runs=0
```

Crashes are written to `rust/fuzz/artifacts/scan/`. Reproduce one with:

```sh
cargo +nightly fuzz run scan rust/fuzz/artifacts/scan/<crash-file>
```

## Corpus

`corpus/scan/` holds small seeds: valid ECUC, non-ECUC XML, CDATA/comments,
truncated input, non-ASCII names and malformed attributes/entities. Add a seed
when a new tokenizer shape is introduced; keep each file small.

## CI

`.github/workflows/fuzz.yml` runs the target weekly and on manual dispatch. It
uploads crash artifacts but is not triggered by pull requests.
