# Implementation — A3 engine crash isolation

1. Add the open-document/crash association to the supervisor.
2. Add the quarantine state and message in the provider.
3. Replay the other sessions lazily.
4. Add a forced-crash test and a recovery-message test.
5. Run the engine and editor suites.
6. Rollback: remove the quarantine branch; the restart path remains.
