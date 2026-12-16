# Design — find request reliability

## Boundary

Two state machines, one per side:

| Side | State | Owner |
|---|---|---|
Page | `query key → {requestId, requested}` | `src/webview/editorMonaco.ts` |
Host | `requestId → answer` (exactly once) | `ecucCustomEditorProvider.handleFind` |

Both must be total: every request is either answered or timed out, and every
key that is entered has an exit.

## Page contract

```ts
// editorMonaco.ts
nativeFindRequests: Map<number, string>           // requestId -> key
nativeFindRequested: Set<string>                   // built key
const FIND_TIMEOUT_MS = 35_000;                    // > doc.search 30 s engine timeout
const FIND_HINT_MS = 2_000;

function settleNativeFind(requestId: number, result: FindResult | undefined, error?: string): void
```

Rules:
- `settleNativeFind` is the only place that deletes from `nativeFindRequests` and
  `nativeFindRequested` and clears the per-request deadline timer.
- On timeout: settle with an error result (`matches: [], total: 0, limited: false`),
  initialise the cache entry for the key to empty only if absent, show one `Details`
  status message, and allow a later search of the same key to post again.
- `applyNativeFindResult` becomes a call to `settleNativeFind` followed by the
  existing cache set and `refreshNativeFind` (which keeps its widget-state guard).
- Whatever invalidates the cache clears the timers too.

## Host contract

```ts
private async handleFind(message, session): Promise<void> {
  let requestId = message.requestId;
  try {
    await session.engineOpening;
    const target = this.engineForFind(session);
    if (target === undefined) {
      await this.postFindError(session, requestId,
        'Search is unavailable because the engine document is not open');
      return;
    }
    const result = await target.engine.searchDocument!(target.docId, message.query, message.options);
    await session.panel.webview.postMessage({ type: 'findResult', requestId, result });
  } catch (error) {
    await this.postFindError(session, requestId, describeError(error));
  } finally {
    // nothing else: every branch above posts exactly once or postFindError reports it
  }
}

private async postFindError(session, requestId, reason): Promise<void> {
  try {
    await session.panel.webview.postMessage({ type: 'findResult', requestId,
      result: { matches: [], total: 0, limited: false }, error: reason });
  } catch { /* disposed panel: nothing to answer */ }
}
```

`postFindError` must not throw; the panel being disposed mid-answer is normal.

## Latency model

First query = 1 engine round trip + queue wait. Queue wait is owned by
`12-16-index-validation-liveness` (priority scheduler at `EngineClient` boundary);
this task records numbers and adds no speculative caching of unread queries.
Repeat query = page cache or (after the search-freshness child) host result cache.

## Tradeoffs

- A page deadline can fire while the engine is still working on a genuinely slow
  request. 35 s sits above the 30 s engine timeout so the engine's own error is
  usually the one that settles; the page deadline only catches lost messages.
- Releasing the key on timeout lets the next query re-post while the previous
  attempt might still finish later; a late result for an old `requestId` is dropped
  by `takeNativeFindQuery` because the id is already gone (generation-guarded rule
  in `editor-lifecycle.md` "Find and replace").

## Rollout / rollback

Host `try/catch/postFindError` and page deadline are independent commits. Gate:
the 20-query webview test plus host test with refused target and disposed panel.
