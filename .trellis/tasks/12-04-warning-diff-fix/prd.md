# Remove the duplicate large-file warning and harden large diff streams

## Goal

Remove the editor's open-time large-file warning entirely now that every size uses
the custom document, and stop the `engine sent an invalid frame` failure when
comparing two ~20 MB ARXML files.

## Requirements

- Delete the editor warning modal, the in-webview notice page and
  `arxmlScope.ecuc.largeFileLimitMB`; opening a large file goes straight to the
  custom ECUC editor.
- Keep the text editor only as an explicit `Open With` choice.
- Keep the separate diff warning (it is a single confirmation, not duplicated).
- Reproduce the 20 MB diff failure through `EngineClient` and the diff panel path.
  Fix the host frame assembly or the engine chunk size so the diff opens with rows
  and search works.
- Add a regression that diffs two ~20 MB files without an invalid frame.
- Update tests, user docs and the changelog.

## Acceptance Criteria

- [ ] Opening a 20 MB and a 60 MB file shows no warning modal or notice page.
- [ ] `largeFileLimitMB` is gone from the manifest and settings docs.
- [ ] A 20 MB pair diff opens, shows rows, and searches without
  `engine sent an invalid frame`.
- [ ] The headless engine regression and the extension diff test pass.
- [ ] Full gates, boot, engine smoke, Rust, parity and benchmark pass.

## Constraints

- Do not reintroduce a size gate or text-editor fallback.
- Do not change ECUC diff semantics or the engine's diff output.
- If the frame bug is a stale build, prove it with the rebuilt bundle and add the
  regression so a future stream regression is caught.

## Out Of Scope

- Large-file diff virtualization/paint performance.
- The engine-reuse track.
