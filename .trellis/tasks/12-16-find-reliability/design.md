# Design — find request reliability

## Boundary

Two independent state machines, one per side:

| Side | State | Owner |
|---|---|---|
Page | `query key → {requestId, status: pending\|settled}` | `src/webview/editorMonaco.ts` |
Host | `requestId → answer` (exactly once) | `ecucCustomEditorProvider.handleFind` |

Today the page's "pending" can be entered without an exit, and the host's answer
is optional. Both must become total functions.

## Page contract

```ts
interface NativeFindEntry { requestId: number; settled: boolean }
// nativeFindRequested: Map<string, number>  (key -> requestId)   [was Set]
// one settle path used by result, error, timeout, invalidation:
function settleNativeFind(key: string, outcome: FindOutcome): void
```

Rules:
- `settleNativeFind` is the only place that deletes from `nativeFindRequested`.
- Deadline (`FIND_TIMEOUT_MS ≈ 10_000`): settle with `{matches: [], timedOut: true}`,
  show one `Details` notice, allow a later re-ask.
- A settled *empty* result stays cached but carries the revision it was computed
  for (`12-16-incremental-search-freshness` adds the revision); a rebuild
  revision bump clears it.
- `applyNativeFindResult` caches regardless of widget state; only the re-render is
  conditional (keeps the existing generation guard, spec
  `editor-lifecycle.md` "generation-guarded").

## Host contract

```ts
private async handleFind(message, session): Promise<void> {
  try {
    await session.engineOpening;
    const target = this.engineForFind(session);
    if (!target) return void this.postFindError(...);
    const result = await target.engine.searchDocument!(...);
    await post({ type: 'findResult', requestId, result });
  } catch (error) {
    this.noteEngineQuarantine?.(session);
    await this.postFindError(session, message.requestId, describeError(error)); // never skips
  }
}
```

`postFindError` must also survive a disposed panel (`try/catch` around
`postMessage`), because a disposed panel is a normal race, not a failure.

## Latency model

First query = 1 engine round trip + queue wait. Queue wait is owned by
`12-16-index-validation-liveness` (interactive lane); this task only records the
number and must not add speculative caching of unread queries.

Deadline numbers (fixed here so the implementer does not invent them):
`doc.search` has a 30 s engine timeout (`coreEngine.ts` `request` default), so the
page deadline is **35 s** and a non-blocking "still searching" hint appears at
2 s. A page timeout never aborts real work; it only releases the key so the next
query is not blocked.

## Rollout / rollback

Page bookkeeping is self-contained; host try/catch is two lines. Both revert
alone. Gate: the 20-query scenario in the PRD acceptance criteria.
