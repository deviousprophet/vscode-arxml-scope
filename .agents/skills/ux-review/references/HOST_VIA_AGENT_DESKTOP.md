# Driving the development host with agent-desktop

A second, script-free way to bring up the Extension Development Host: agent-desktop drives the real
window over the Windows accessibility tree plus physical input. Use it for a quick sanity pass —
"does the host come up, does the editor open, does a click resolve a reference" — without the
Playwright suite.

Use `scripts/host/run.mjs` instead when you need DOM assertions, metrics, scenario replay or
artifacts. Do not add a CDP client here; the runner already owns that path.

## Prerequisites

- agent-desktop MCP started **with `--headed`**:

  ```jsonc
  "agent-desktop": { "type": "local", "command": ["npx", "-y", "agent-desktop", "mcp", "--headed"] }
  ```

  The global flag is fixed at server start, so a config change needs an OpenCode restart.

- `node esbuild.js` has produced `dist/`.

Headless agent-desktop can observe but **cannot drive**: clicks return `POLICY_DENIED`
(`direct semantic delivery is unavailable and physical fallback is denied`) and `press` returns
`ACTION_FAILED` with `details.check: process_focus`. That is the flag being wrong, not the host.

## Bring the host up

`desktop_launch` with the installed VS Code and the extension development args:

```
desktop_launch {
  app: "C:\\Users\\<you>\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe",
  args: ["--extensionDevelopmentPath=<repo>", "--new-window", "<repo>", "<repo>\\examples\\synthetic-ecuc.arxml"]
}
```

`data.window.id` is the window handle; `data.window.is_focused` is normally `false` and does not
block headed input. `launch` attaches to a running instance by default — if the user already has
VS Code open the new window belongs to that process, so do not finish with `close-app`, which would
close their editor too.

## Read the host

`desktop_snapshot` with `interactive: true`. Useful signal that costs nothing:

- window title carries `[Extension Development Host]` once the host is up
- `tab` items list open editors and side-bar views
- the `status` bar carries the extension's own evidence, e.g. `ARXML Scope: 82 files indexed`,
  `ARXML Scope: 240 problems`, `ARXML Engine`

Refs are minted per snapshot (`@s3udeg689cu2gb:e1` → `@s2h3ivnbz2n4na:e1`). Reusing a ref from an
older snapshot returns `STALE_REF`; snapshot again instead of retrying.

## Drive it

Press with `combo`. Open a custom editor through the command palette:

```
desktop_press { app: "Code.exe", combo: "ctrl+shift+p" }
desktop_press { app: "Code.exe", combo: "O" }     // one call per character
desktop_press { app: "Code.exe", combo: "Return" }
```

Two traps, both measured:

- **`desktop_type` does not work on VS Code textfields.** Every attempt fails with
  `ACTION_FAILED: "Target element lost focus before physical input delivery"`, even with a
  freshly minted ref. VS Code's Chromium input proxy never reports the focus state the pre-flight
  check needs. Send characters with `desktop_press` instead.
- **`desktop_set_value` succeeds and lies.** It reports `delivered_verified` and a correct
  `post_state.value`, but `ValuePattern.SetValue` fires no input event, so the quick-input filter
  never runs and the list shows *No matching results*. Never treat it as a successful fill.

## Reach into the webview

The webview DOM is **invisible to the accessibility tree**, even when it has focus. A snapshot of an
open ECUC editor shows `[document] synthetic-ecuc.arxml` and nothing inside it — no breadcrumb, no
`DETAILS` panel.

`desktop_click` on that `document` ref also fails (`"every step answered false"`; the element
carries no Invoke). Use physical pointer input with coordinates read off a screenshot:

```
desktop_screenshot { app: "Code.exe" }
desktop_mouse_click { app: "Code.exe", xy: "560,483" }
```

`xy` is a `"x,y"` string. Verify the result with another `desktop_screenshot` — for the synthetic
sample, clicking line 18 over `PeerIref` must fill `DETAILS` with definition
`/Synthetic/SampleModuleDef/Main/PeerIref`, target `/Synthetic/SampleModule/Main/Sub`, and
*2 definitions found*.

Because the webview cannot be read, assertions on its content stay with the Playwright runner.
agent-desktop answers "is it rendered and does it respond"; it does not answer "is the markup
right".

## Clean up

`desktop_close_app { app: "Code.exe" }` only when this session launched the instance. The result
reports `disposition.delivery: delivered_verified` with `Process exit` in `steps`.
