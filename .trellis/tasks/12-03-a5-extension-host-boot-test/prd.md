# A5 extension-host boot test for editor and diff

## Goal

Prove the real custom editor and diff page boot in the extension host, including a cold start and a slow Monaco worker.

## Requirements

- Open the real custom editor through VS Code and wait for the first rendered rows.
- Repeat for the diff page and its first rendered document.
- Cover a cold start and a deliberately slow Monaco worker.
- Assert the boot watchdog, Reload recovery and no webview API exception.
- Run the test in a dedicated boot gate on at least one CI OS matrix entry; the normal unit suite stays fast and load-independent.

## Acceptance Criteria

- [ ] The test fails against the old double-acquire boot bug.
- [ ] The editor and diff both render their first rows.
- [ ] The slow-worker path recovers instead of showing an empty page.
- [ ] No flake in repeated local runs.

## Dependencies / Notes

- Parent: v0.15.0 release.
- Release gate: do not tag v0.15.0 without it.
- Existing bootWatchdog tests are host-unit tests, not an end-to-end custom-editor boot.

## Out Of Scope

- A full Playwright journey for every editor command.
- Replacing the watchdog unit tests.
