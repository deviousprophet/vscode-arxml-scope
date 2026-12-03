# Implementation — A4 supervisor memory

1. Remove the stored full text from the supervisor.
2. Replay from `TextDocument.getText()` on reopen/restart.
3. Keep the version/change handshake correct.
4. Measure memory and edit latency.
5. Run supervisor, editor, undo/redo and replay tests.
6. Rollback: restore the stored text path if replay correctness fails.
