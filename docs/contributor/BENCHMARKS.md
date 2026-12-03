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

`npm run benchmark` runs the TypeScript benchmark suite; the TypeScript index benchmark was retired
with the index fallback. `npm run benchmark:index` runs the Rust benchmark directly against
`arxml-core`; it does not start the engine or serialise `FileIndex` JSON.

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
| Index build (parse + workspace + lookups) | small | — | 6.1 ms | ok |
| Index build (parse + workspace + lookups) | large | ≤ 400 ms at 54 MiB | 89.5 ms (parse 80.4 ms, lookups 9.1 ms) | ok |
| Retained index heap | small | — | 0.84 MiB | ok |
| Retained index heap | large | ≤ 36 MiB | 29.37 MiB | ok |
| Peak Rust heap during the run | large | — | 138.59 MiB | — |
| Element hit / miss lookup | large | — | 0.0003 / 0.0006 ms | trend |
| Definition lookup | large | — | 0.0003 ms | trend |
| First reverse map build | large | — | 23.69 ms | trend |
| Warm reverse lookup | large | — | 0.0006 ms | trend |
| Reference resolution | large | — | 0.0014 ms | trend |
| One-file save (rebuild + upsert) | large | — | 11.10 ms | trend |

The small case measured 6.1 ms build, 0.84 MiB retained and 2.2 ms per save.

Both release targets now pass. The workspace parses straight into the compact
per-file store: the tokenizer scans UTF-8 bytes, hands borrowed tag, attribute
and text spans to the builder, and the builder writes fixed-size rows with
interned path components and a dense value arena, so no owned `IndexElement`
tree is produced for a workspace build. The owned model remains only for the
single-file/diagnostic builder and is covered by a test that compares it with the
compact path on every golden fixture. A bulk workspace build parses independent
files across the available cores and reassembles them in input order; lookup
construction is 9 ms of the 89.5 ms build. The same build on one worker measured
360–410 ms across repeated runs on this machine; the bulk path keeps a wide
margin for the gate.

## Native memory in engine status

`ARXML Scope: Show Engine Status` reports the engine process's resident set. The
engine answers a `status` request with `memoryBytes`, so the number is available
on Linux, Windows and macOS; the host falls back to `/proc` on Linux when the
request is unavailable. The field is a process metric, not the retained index
number above.

## ECUC editor open cost

Measured with the opt-in probe in `src/test/extension/capacityMeasure.test.ts`,
which calls the real `EcucEditorProvider` with the real Rust engine (scan, row
build, engine open, engine rows) and prints one `CAPACITY-MEASURE` line. Host RSS
includes the generated fixture text.

| Case | Rows | First paint | Rows settled | Host RSS peak | Engine memory |
|---|---|---|---|---|---|
| 4.3 MiB, real `TextDocument`, + one edit | 12,314 | 123 ms | 846 ms | 258.8 → 441.4 MiB | 56.6 MiB |
| 99.9 MiB, synthetic document | 283,222 | 2.3 s | 6.4 s | 579.2 → 1190.2 MiB | not reported |
| 202.2 MiB, synthetic document | 572,601 | 3.6 s | 12.5 s | 888.2 → 1979.9 MiB | not reported |

The edit round trip at 4.3 MiB was 90 ms. A synthetic document means only VS Code's
own document synchronization is skipped: the provider, TypeScript scan, row build
and engine are the real ones.

Desktop VS Code refuses to synchronize extension-host text documents above 50 MB
with `Files above 50MB cannot be synchronized with extensions`. A probe at 47.6 MiB
opened the custom editor normally; 52.0 MiB failed before the provider rendered.
That platform ceiling is why the 100/200 MiB rows are synthetic. The default policy
warns at 20 MiB and hard-warns at 50 MiB, so the reachable warning range on this
host is 20–50 MiB; the policy itself is covered by `core/documentSize.test.ts`.

Run it with:

```
npm run engine:build
$env:ARXML_SCOPE_CAPACITY='1'; $env:ARXML_SCOPE_CAPACITY_MIB='100'
npx vscode-test --fgrep "CAPACITY-MEASURE" --timeout 900000
```

Use `ARXML_SCOPE_CAPACITY_MIB=200` for the hard tier. The earlier 25.9 MiB
per-side pair numbers are in `docs/contributor/TEST_PLAN.md` (PERF-08).
