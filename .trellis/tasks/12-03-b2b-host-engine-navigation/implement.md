# Implementation — B2b host IO/watching/navigation

1. Wire the host watcher/file reads to the engine index.
2. Route navigation through the engine.
3. Keep replay/quarantine.
4. Add a workspace-change test and a navigation test.
5. Run the editor, diff and engine suites.
6. Rollback: switch navigation back to the TS index.
