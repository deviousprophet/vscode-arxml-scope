# Implementation plan — reliable ECUC webview boot

## 1. Two-phase watchdog

- Extend `src/host/bootWatchdog.ts` with `watchBootPhases({ onScriptSilent, onReadySilent }, scriptTimeoutMs, readyTimeoutMs)`:
  - initial timer → script warning,
  - `scriptStarted()` clears it and starts the ready timer,
  - `ready()`/`dispose()` cancel everything,
  - each callback fires at most once.
- Add `src/test/extension/bootWatchdogPhases.test.ts` for script-silent, ready-silent, ready-success and dispose.
- Add `{ type: 'bootStarted' }` to the webview-to-host protocol and dispatch it before `ready`.
- In `editorMonaco.ts`, post `bootStarted` at module entry before `mountEditor`.
- In the provider, call `scriptStarted()` on that message and `ready()` on `ready`.

## 2. Bounded worker load

- Add `src/webview/monaco/workerSource.ts` with `loadWorkerSource(uri, fetchImpl, timeoutMs)` using `AbortSignal.timeout`.
- `setup.ts` uses it, falling back to the existing blob worker; log the fallback.
- Add `src/test/webview/workerSource.test.ts`:
  - HTTP failure → undefined,
  - text success → source,
  - never-resolving fetch aborts within the timeout → undefined.

## 3. Ready before hydration

- In `mountEditor`, post `ready` before the `pendingMessages` loop.
- Keep the editor/model/sidebar fully initialized before the post.
- Add a preview timing assertion: `ready` is observed before a large pending document is hydrated.

## 4. Timing and recovery

- Add an optional `log` callback to `EcucEditorProvider`; `extension.ts` creates `ARXML Scope Editor` and passes it.
- Log resolve start, scan duration, HTML set, bootStarted, ready, worker fallback.
- On script/ready timeout, show a warning with a `Reload` action. Reload re-sets `webview.html` and re-arms the phases; keep the developer-tools hint for the script phase.
- Keep the stale-draft reload message separate.

## 5. Tests and gates

1. `npm run check-types`
2. `npm run lint`
3. `npm test`
4. `npm run engine:smoke`
5. `npm run rust:test`
6. Preview: cold/warm open timing; simulated slow worker; script/ready timeout behavior.

## Rollback points

- The two-phase watchdog and `bootStarted` message are additive; reverting them restores the single 10 s timer.
- The worker timeout helper can be bypassed by returning to the direct `fetch` call.
- The ready-order change is local to `mountEditor`; the timing logger is optional.
