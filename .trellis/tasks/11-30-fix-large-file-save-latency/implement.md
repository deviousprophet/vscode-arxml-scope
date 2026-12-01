# Implement: save latency on large ARXML files

Ordered checklist. Each step keeps the tree buildable.

## 1. IndexService skip policy

- Add a private `stableUntil = new Map<string, number>()`.
- `public markProjectionStable(uri: vscode.Uri): void` stores `key -> Date.now() + 2000`.
- In `schedule(uri)` (the watcher path, before the debounce timer), consume the key:
  - skip and delete the mark when it is live and `this.index.file(key) !== undefined`;
  - drop an expired mark and continue with the normal reindex.
- Do not change create/delete handling or `reindexFile` itself.

Validation: `npm run check-types`.

## 2. Provider edit classification

- Extend `EditorSession` with `indexStable: boolean` (initial `true`).
- In `applyEngineChange`, set:
  `session.indexStable = patch !== undefined && !patch.structural && patch.rows.every((row) => row.kind === 'parameter');`
  before the structural early return.
- Add an optional constructor callback `noteStableSave?: (uri: vscode.Uri) => void`.
- In `onWillSaveTextDocument`, inside the existing `event.waitUntil(...)`, after
  `await this.flushBeforeSave(session)`, call `this.noteStableSave?.(session.document.uri)` when
  `session.indexStable`.

Validation: `npm run check-types`.

## 3. Wiring

- In `extension.ts`, pass `(uri) => indexService.markProjectionStable(uri)` to the provider.
- Keep construction order: `indexService` exists before the provider.

Validation: `npm run lint`.

## 4. Tests

- `src/test/extension/indexService.test.ts`:
  - a live mark skips one watcher reindex for an indexed file;
  - the mark is consumed (the second change reindexes);
  - an unindexed file ignores the mark;
  - an expired mark reindexes.
  Use the existing injected reader as the call counter. If the watcher path is not reachable from
  the test, extract the decision into a small private helper and test through a public method that
  the watcher also calls.
- `src/test/extension/editing.test.ts` (or the provider test that already mocks the engine):
  - a parameter value patch marks the save;
  - a structural patch does not;
  - a reference-row patch does not.

Validation: `npm test` (focused file first, then the full suite).

## 5. Proof

- Re-run the engine baseline harness and record the unchanged numbers in
  `research/baseline.md`.
- Assert the skip path with the test counter; the avoided cost is the measured 1.8 s reindex.
- If a real host run is practical, save a value edit in `all-cases.arxml` and confirm no second
  parse (`doc.open`/`doc.rows`) follows the save.

## 6. Gates

```bash
npm run check-types
npm run lint
npm test
npm run engine:smoke
npm run rust:test
```

Update `.trellis/spec/frontend/` if the save/index contract is documented there.

## 7. Rollback points

- After step 1: reverting the IndexService change restores the old watcher behavior.
- After step 3: removing the wiring disables the skip without touching edit classification.
