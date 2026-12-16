# Design — index/validation liveness and priority scheduler

## Boundary

Client-core is the only shared chokepoint for every op:

```
provider / indexService / validationService
   -> CoreEngine (doc.*, text.*, diff.*, copy.*, index.*)
      -> EngineSupervisor (doc ids, restart, replay)
         -> EngineClient.send  <=== priority queue lives here (or in supervisor wrapper)
            -> one request frame to the engine's single blocking loop
```

`EngineWorkspace` only calls `index.*`, so priority placed there cannot order
interactive requests. Put the queue in `EngineClient` (or in `EngineSupervisor`'s
wrapper around the client) so it sees every op.

## Change 1 — no repaint on index notify (provider)

`push()` is currently subscribed to every `notify()` (`ecucCustomEditorProvider.ts:617`).
The panel consumes `document`/`documentRows` (rows/revision), header, settings,
selection, and cross-file details for the current node. Rows change only on
buffer edits; cross-file details change only when the indexed file set affecting
the current node changes.

Contract:

- Keep the subscription but call a cheap panel-details refresh, not `push()`.
- `push()` keeps running only from buffer edits, settings changes, version moves,
  or a deliberate Reload.
- The details refresh recomputes/posts only the details message if its answer for
  the current node differs from the last posted one (compare by node + definition
  result identity).
- Invariant I5: an index notification never produces `document`/`documentRows`
  when `document.version` is unchanged.

Tradeoff: if a file that supplies a definition for the current node changes, the
details refresh must actually update it. That is exactly the conditional path; test
both: unrelated file indexed → zero posts; related definition changed → one
details post, still zero row posts.

## Change 2 — priority scheduler at EngineClient boundary

Two chains in `EngineClient` (or a thin wrapper it owns):

```ts
// priority classes derived from op name
type Lane = 'interactive' | 'background';   // 'demand' added by demand-first-scheduling
// interactive: doc.*, text.*, diff.*, copy.*, hello
// background:  index.*
```

- Interactive requests are written to `child.stdin` ahead of queued background
  frames.
- Background frames are drained one at a time, between interactive checks; never
  several back-to-back while an interactive request is waiting.
- The engine loop is single-threaded, so bound on interactive wait = current
  in-flight engine frame (not the whole multi-frame `loadMany`, because each batch
  is already its own `index.loadMany` request in `EngineWorkspace.loadBatches`).
- `EngineWorkspace` stays serial for `index.*` (background). No interleaving of
  `index.loadMany` with `index.*` reads; `resolveTarget`, `referencesFor`,
  `definition*`, `snapshot` remain on the background chain.
- The supervisor's replay/restart and `hello` handshake are interactive.

Rejected alternative: engine-side priority queue (needs reading ahead while busy:
threaded engine/protocol v2). Bound here is one frame.

## Change 3 — validation does not queue behind the build

`ValidationService.pass()` currently:

```ts
const synced = await this.index.whenEngineIndexSynced({ timeoutMs: IDLE_WAIT_MS });
return { synced, files: await this.index.snapshotAsync() };
```

`whenEngineIndexSynced` is `engineWorkspace.whenIdle()` raced with a 5 s timer
(`indexService.ts:322-340`); on timeout it still calls `snapshotAsync()`, which is
queued behind any index work via `EngineWorkspace.schedule`. Fix:

- If `synced === false`, do not call `snapshotAsync()`; record a deferred/incomplete
  outcome (`outcome: 'incomplete'`, keep the previous diagnostics, hide or show a
  "waiting for index" status), and let the build's completion resolve trigger a
  new pass. `ValidationService` already handles `result.incomplete`
  (`publishedPass`).
- Revision-gate passes: remember `{ revision, config }` of the last **complete**
  pass; `request()` is a no-op when both are unchanged. Do not mark an incomplete
  pass as done for that revision (settle only on complete).
- Keep the existing debounce (`DEBOUNCE_MS = 400`) and dirty rerun
  (`validationService.ts:311-340`).

Tradeoff: a validation pass waits for index idle; while a long build runs the
status shows the index spinner (single status area, no duplicate validating
spinner). That is truthful. If both statuses are separate, show "validating after
index" text rather than a second spinner.

## Change 4 — read-once drain (index service)

`drainDirtyDuringBuild` takes a snapshot of `dirtyDuringBuild` and clears it;
`finishBuilding` re-reads whatever arrived afterwards. Today a key can be read in
the drain and again in `finishBuilding` if the drain loop's own `reindexFile`
re-adds it. Track a per-key generation counter or only re-read keys added during
the drain, and test one key = one read.

## Measurement contract

Status tooltip gains: passes, whether last pass was deferred, and last build
duration. Write the numbers in `implement.md` step 1 and compare after.

## Rollout / rollback

Changes 1-2 are independent and revertible alone. Change 3 is two-line
validation/service gating. Change 4 is a small index-service fix. Priority values
`demand` are reserved for `12-16-demand-first-scheduling`.
