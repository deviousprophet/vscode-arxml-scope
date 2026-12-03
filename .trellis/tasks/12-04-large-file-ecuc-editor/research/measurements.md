# Large-file open measurement

Probe: `src/test/extension/capacityMeasure.test.ts`, real `EcucEditorProvider` and real Rust engine.
Host RSS includes the generated fixture text.

| Document | Rows | First paint | Rows settled | Host RSS peak | Edit round trip |
|---|---|---|---|---|---|
| 4.3 MiB real `TextDocument` | 12,314 | 123 ms | 846 ms | 258.8 → 441.4 MiB | 90 ms |
| 99.9 MiB synthetic | 283,222 | 2.3 s | 6.4 s | 579.2 → 1190.2 MiB | n/a |
| 202.2 MiB synthetic | 572,601 | 3.6 s | 12.5 s | 888.2 → 1979.9 MiB | n/a |

Engine memory was reported as 56.6 MiB on the 4.3 MiB run; the larger runs did not report it.

## Platform ceiling

Desktop VS Code 1.149 refuses to synchronize extension-host text documents above 50 MB:

```
CodeExpectedError: cannot open file:///.../capacity.arxml.
Detail: Files above 50MB cannot be synchronized with extensions.
```

A 47.6 MiB fixture opened the custom editor normally; 52.0 MiB failed before the provider rendered.
The 100/200 MiB rows therefore use a synthetic document shape: only VS Code's own document sync is
skipped, the provider, scan, row build and engine are real. The shipped warning defaults are 20 MiB
soft and 50 MiB hard, so the reachable warning range is 20–50 MiB; above 50 MB VS Code blocks the
document before the extension.

## Commands

```
npm run engine:build
$env:ARXML_SCOPE_CAPACITY='1'; $env:ARXML_SCOPE_CAPACITY_MIB='20'
npx vscode-test --fgrep "CAPACITY-MEASURE" --timeout 900000
```

`ARXML_SCOPE_CAPACITY_MIB=200` produces the hard-tier row. Output is one `CAPACITY-MEASURE` JSON line.
