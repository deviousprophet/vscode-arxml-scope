# Make ECUC webview opening reliable and observable

## Goal

Opening a valid ECUC `.arxml` must reliably show the editor. It must not report “the page did not start” while the page is still loading, and a genuine failure must give an actionable message instead of an unexplained stuck header.

## Reported Behavior

- A valid file sometimes opens normally.
- The same file sometimes takes noticeably longer.
- Occasionally the panel appears stuck and a notification says the ECUC editor page did not start and to run `Developer: Open Webview Developer Tools`.

## Current Boot Path

1. `resolveCustomTextEditor` synchronously runs `scanEcucValues(document.getText())`.
2. It sets `webview.html` and starts a fixed **10 s** `watchBoot` timer.
3. The webview loads the Monaco bundle and awaits `ensureMonacoEnvironment()`.
4. `resolveWorkerUrl` fetches the worker asset with **no timeout**; a stalled fetch blocks `mountEditor` indefinitely.
5. `mountEditor` builds the editor, processes any pending messages, and only then posts `{ type: 'ready' }`.
6. `handleReady` settles the watchdog and pushes rows.

The warning therefore means “no ready within 10 s”, not necessarily “the page failed”. A slow cold start, a stalled worker fetch, a busy extension host or a large synchronous scan can all trigger it while the page is still becoming usable.

## Requirements

- Distinguish **script never started** from **script started but the editor is still booting**:
  - an early `bootStarted` message from the page settles the “script failed to load” concern,
  - a longer, bounded `ready` timeout covers Monaco/editor startup,
  - the final warning names the phase and offers a recovery action (at minimum a reload).
- `resolveWorkerUrl` must never await an unbounded fetch: use a short timeout and fall back to a blob/no-op worker so the editor can still render.
- Post `ready` as soon as the editor shell is interactive; do not process heavy pending hydration before it.
- Add boot timing diagnostics (scan, html, worker, editor, ready) to a dedicated output channel or the existing log surface so a slow open can be attributed.
- Do not block the panel on engine opening or workspace indexing; those remain background work.
- Preserve the current behavior: a genuinely failed page still produces a developer-tools hint, and a successful page never shows a failure notification.
- Add regression coverage for the watchdog phases and the worker timeout/fallback.

## Acceptance Criteria

- [ ] A cold open of a representative large file reaches `ready` and is interactive without the failure notification; the timing log shows each boot phase.
- [ ] A simulated stalled worker fetch falls back within a bounded time and the editor still opens.
- [ ] A simulated script-load failure produces the developer-tools warning after the script-start timeout, not after a full editor timeout.
- [ ] A script that starts but stalls before editor creation produces a distinct “still starting” warning after the longer ready timeout, with a reload action.
- [ ] `ready` is posted before pending row hydration, so a large pending payload cannot delay the handshake.
- [ ] Unit tests cover two-phase boot timing and worker fallback; preview/integration measures a cold and warm open.
- [ ] `npm run check-types`, `npm run lint`, `npm test`, `npm run engine:smoke`, `npm run rust:test` pass.

## Out Of Scope

- Rewriting the Monaco bundle or the Rust engine.
- General large-file rendering speed beyond the boot path.
- New user-facing settings for timeout values.

## Notes

- The fixed `BOOT_TIMEOUT_MS = 10_000` and the unbounded worker fetch are the two concrete hazards to validate first.
- The provider already logs and exposes a reload message for stale drafts; reuse that recovery surface where possible.
- The fix should be applied on a new `fix/webview-boot-reliability` branch.
