# Text features in the engine — baseline

Baseline recorded at v0.17.0 (`f4b0e54` merged validation, `9ee7c28` merged large-file open), before any change in this task.

## Host path today

- `src/host/textFeatures.ts` builds `scanEcucValues(document.getText())` for the plain text buffer on symbols, links, hover and token lookup; `src/core/text/arxmlFeatures.ts` derives the answers.
- Definition and references already resolve through `IndexService` / the engine; only the token at the cursor comes from the TypeScript scan.

## Measured (26 MiB `large-file-load`, `npm run benchmark`)

| Row | Value |
|---|---|
| scan | 184 ms |
| edit-latency engine open | 1752 ms |
| edit-latency rows | 841 ms |
| JSON payload | 49 MiB |

## Reference-dense fixture (53 MiB, 196k rows)

| Row | Value |
|---|---|
| scan | 661–731 ms |
| rows | 833–928 ms |

## Targets for this task

- No host-thread text-feature task above 50 ms on the 26 MiB fixture.
- One engine parse per document version; `text.symbols`, `text.token`, `text.links` and `text.hover` reuse it.
- Provider answers for the unsaved buffer, not only the saved file.

Measurements after the flip are appended to this file.

## After the flip (26 MiB fixture, `npm run benchmark`)

`textFeaturesBenchmark` builds the shared 26 MiB `buildEcucArxml('left')` document (27,172,691 bytes),
opens it once, then measures each request at the client boundary. The symbols answer is split so the
host JSON parse is visible separately from the engine work.

| Path | Host-thread work | Engine request |
|---|---:|---:|
| `text.open` (parse once per version) | — | 454 ms |
| `text.symbols` | 26 ms (JSON parse) | 445 ms |
| `text.token` | included | 19 ms |
| `text.links` | included | 73 ms |
| `text.hover` | included | 15 ms |

- The only host-thread task above a few milliseconds is the symbols JSON parse at 26 ms, under the
  50 ms target; every other answer is smaller.
- `text.open` is sent once per document version and `text.symbols`, `text.token`, `text.links` and
  `text.hover` reuse the cached parse.
- The benchmark workspace is empty, so the 26 MiB run reports zero resolvable links; the parity suite
  covers link and hover resolution on the committed definition fixtures.
