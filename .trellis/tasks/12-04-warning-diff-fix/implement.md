# Implement: warning removal and large diff frames

## Checkpoint 1: remove the editor warning

- [ ] Delete the notice page, CSS, shell, protocol types and build entry.
- [ ] Delete `arxmlScope.ecuc.largeFileLimitMB` and the editor warning path;
  `resolveCustomEditor` starts the editor directly.
- [ ] Keep the diff warning and `documentSize`'s diff decision.
- [ ] Update/delete the warning tests, docs and changelog entry.
- [ ] Build and verify a 20 MB and 60 MB file open without a warning.

## Checkpoint 2: large diff reproduction

- [ ] Add a headless `EngineClient` regression that opens two generated ~20 MB
  texts and runs `diff.compute` + `diff.search`.
- [ ] Add the extension diff test for the same pair.
- [ ] If it fails, fix the engine chunking by encoded byte size and/or the host
  frame validation; prove no invalid frame.
- [ ] If it passes on the rebuilt bundle, record the stale-build cause and keep
  the regression.

## Checkpoint 3: finish

- [ ] Full gates: check-types, lint, compile-tests, vscode-test, boot gate,
  engine smoke, Rust tests, parity, benchmark.
- [ ] Fallow in-scope zero.
- [ ] Changelog/docs.
- [ ] Archive the task and update #70 title/body.

## Stop conditions

- The 20 MB diff reproduces a frame bug that requires a protocol redesign; stop
  and report the failing frame sizes.
- A warning is still reachable from the open path; do not ship until it is gone.
