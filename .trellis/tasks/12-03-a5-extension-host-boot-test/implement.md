# Implementation — A5 extension-host boot test

1. Add a fixture and a `bootE2E.test.ts` under `src/test/extension`.
2. Open the real editor and diff through VS Code and wait for `ready` plus the first document rows.
3. Add the bounded slow-worker switch and assert the watchdog/recovery path.
4. Add the assertions for the first row and the absence of the API-acquisition error.
5. Run `npm run compile-tests` and `npx vscode-test --grep "boot"`.
6. Keep the test out of the per-PR critical path only if it is genuinely too slow; otherwise leave it in the suite.
7. Rollback: remove the test only, no product code.
