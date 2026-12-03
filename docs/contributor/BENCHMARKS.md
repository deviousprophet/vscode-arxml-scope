# Index benchmarks

Release evidence for the Rust workspace index. The numbers are a trend and a
release gate, not a per-pull-request gate: keep the same fixture shape and
machine class when comparing runs, and record the machine below with any new
result.

## Running

```bash
npm run benchmark:index                      # small and large release-size cases
npm run benchmark:index -- --smoke           # compile-and-run check, small case only
```

`npm run benchmark` still runs the TypeScript benchmark suite, including
`indexBenchmark` for the TypeScript oracle. `npm run benchmark:index` runs the
Rust benchmark directly against `arxml-core`; it does not start the engine or
serialise `FileIndex` JSON.

Each run prints one JSON record per stage. `retainedMiB` is the live Rust heap
over the pre-fixture baseline after the source text is dropped, measured with a
counting global allocator in the benchmark target. `status` is `over-target`
when a release target is missed, but the benchmark still exits 0 because it is
not a gate.

## Fixture

Synthetic ECUC module configuration values with cross-file references and a
small definitions file:

| Case | Files | Source | Elements | References | Definitions |
|---|---:|---:|---:|---:|---:|
| small | 5 | 1.07 MiB | 4,036 | 192 | 25 |
| large | 41 | 59.20 MiB | 230,440 | 6,400 | 25 |

The large case is the 54 MiB class from the release targets, with one file per
synthetic module and references to the next module.

## Measured result

Windows 11 (10.0.26300), Intel Core i5-12400F (6 cores / 12 threads), 16 GB RAM,
Node 26.13.1, rustc 1.97.1, `cargo bench` (`bench` profile, optimized), 3 Dec 2026.

| Metric | Case | Release target | Measured | Status |
|---|---|---:|---:|---|
| Index build (parse + workspace + lookups) | small | — | 15.4 ms | ok |
| Index build (parse + workspace + lookups) | large | ≤ 400 ms at 54 MiB | 881 ms (parse 773 ms, aggregate 97 ms, lookups 11 ms) | over target |
| Retained index heap | small | — | 0.90 MiB | ok |
| Retained index heap | large | ≤ 36 MiB | 30.19 MiB | ok |
| Peak Rust heap during the run | large | — | 235.97 MiB | — |
| Element hit / miss lookup | large | — | 0.0003 / 0.0006 ms | trend |
| Definition lookup | large | — | 0.0003 ms | trend |
| First reverse map build | large | — | 27.35 ms | trend |
| Warm reverse lookup | large | — | 0.0007 ms | trend |
| Reference resolution | large | — | 0.0015 ms | trend |
| One-file save (rebuild + upsert) | large | — | 21.96 ms | trend |

The small case measured 15.4 ms build, 0.90 MiB retained and 4.1 ms per save.

The retained heap now meets the release target: the workspace converts every
`FileIndex` into one compact per-file element store (fixed-size rows, interned
path components, a dense definition/value arena) and the path and reverse maps
hold indices instead of cloned elements. Build time is still over target. Parse
dominates it: roughly 520 ms tokenizer plus 250 ms builder for the 59.20 MiB
fixture, with 97 ms of conversion and 11 ms of lookup construction. Closing the
remaining gap needs the tokenizer and builder to hand the compact store
allocation-light spans instead of the owned `IndexElement` tree; this release
records the current profile rather than changing index behaviour further in B4.

## Native memory in engine status

`ARXML Scope: Show Engine Status` reports the engine process's resident set. The
engine answers a `status` request with `memoryBytes`, so the number is available
on Linux, Windows and macOS; the host falls back to `/proc` on Linux when the
request is unavailable. The field is a process metric, not the retained index
number above.
