# Design — reliable, observable ECUC webview boot

## Evidence and likely causes

- `BOOT_TIMEOUT_MS = 10_000` starts immediately after `webview.html` is set. Cold Monaco startup on a busy machine can exceed 10 s, so a healthy page gets a failure warning.
- `resolveWorkerUrl` awaits `fetch(workerUri)` with **no timeout**. A stalled local-resource fetch blocks `mountEditor` before `ready` and the page never settles the watchdog.
- `resolveCustomTextEditor` runs `scanEcucValues(document.getText())` synchronously before the HTML is set. A large file plus workspace indexing or engine startup can delay the panel.
- `mountEditor` posts `ready` only after processing every pending message; a large pending payload can delay the handshake.
- If the script bundle itself fails to execute (CSP, missing asset, webview crash), no code can report `ready`; the current 10 s warning is the only signal and gives no phase or recovery.

The plan addresses the deterministic hazards first; the timing log then identifies any remaining large-file or engine contention.

## Two-phase boot

Add a `bootStarted` page message, posted at module entry before `mountEditor`:

```ts
if (document.getElementById('tree')) {
  postToHost({ type: 'bootStarted' });
  void mountEditor();
}
```

Host watchdog becomes two-phase:

1. **script wait** (short, e.g. 10 s): no `bootStarted` means the script never ran; warn with the developer-tools hint.
2. **ready wait** (longer, e.g. 30 s): script started but the editor is still booting; warn with a “still starting” message and a Reload action.

`handleReady` settles the ready phase. `dispose` cancels both. A page that is merely slow no longer gets the “did not start” message.

## Bounded worker load

Extract the worker fetch into `src/webview/monaco/workerSource.ts`:

```ts
export async function loadWorkerSource(
  uri: string,
  fetchImpl = fetch,
  timeoutMs = 3000
): Promise<string | undefined>
```

Use `AbortSignal.timeout(timeoutMs)`; on timeout/HTTP error return `undefined`. `setup.ts` falls back to the existing no-op blob worker and logs the failure. This makes `mountEditor` unable to hang on the fetch.

## Ready before hydration

Move `postToHost({ type: 'ready' })` to immediately after the editor/sidebar setup and **before** the `pendingMessages` loop. The page is interactive at that point; the queued conditions/settings can apply immediately afterward, and the host push happens after `ready` anyway.

## Timing diagnostics

Pass an optional `log(line)` into `EcucEditorProvider` from `extension.ts` (an `ARXML Scope Editor` output channel). Record:

- panel resolve start,
- `scanEcucValues` duration,
- HTML set,
- `bootStarted` arrival,
- `ready` arrival,
- worker fallback reason.

The warning text includes the elapsed phase so a user report is actionable without opening dev tools first.

## Recovery

The failure warning gains a `Reload` action. Reload re-sets `webview.html` and re-arms both boot phases; the provider already tolerates a page reload (`handleReady` re-posts conditions and rows). If the page still cannot start, the next warning is terminal for that attempt and still points at developer tools.

## Compatibility / risks

- One new protocol message (`bootStarted`) and an optional logger; no document/index/engine changes.
- A reload does not discard the TextDocument or drafts; it re-renders from the same session.
- Raising the ready timeout must not mask a genuinely dead page: the script phase remains short and separate.
- Tests can drive the watchdog and worker loader directly; the webview preview can measure warm/cold ready timing.

## Verification shape

- Unit: two-phase watchdog (script silent, ready silent, ready success, dispose), worker timeout/HTTP/text fallback.
- Extension: provider boot timing/log path and reload re-arm.
- Preview: cold and warm open of the seeded large document; assert `ready` before pending hydration and no warning.
- Gates: `check-types`, `lint`, `test`, `engine:smoke`, `rust:test`.
