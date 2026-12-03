# A8 share Monaco between editor and diff pages

## Goal

Reduce the duplicated Monaco payload by sharing it between the editor and diff webviews, if the measured win is real.

## Requirements

- Spike esbuild ESM with splitting or a shared Monaco asset.
- Keep the webview CSP, nonce script loading, worker path and source maps correct.
- Measure VSIX size and cold boot for both pages.
- Keep the change only if the win is material; record the fallback otherwise.

## Acceptance Criteria

- [ ] The two pages share one Monaco copy or the fallback is documented.
- [ ] VSIX and cold-boot numbers are recorded.
- [ ] CSP and worker loading do not regress.

## Dependencies / Notes

- Parent: v0.15.0 release.
- This is not a runtime shared editor instance; the pages remain separate webviews.

## Out Of Scope

- Per-platform VSIX strategy (A8 packaging targets).
- A dual-mode single page.
