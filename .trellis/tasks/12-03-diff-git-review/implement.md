# Implementation — Git revision, folder compare and export

1. Add the Git revision service and the read-only `arxml-git:` content provider.
2. Extend `DiffPanel.open` with optional labels and a read-only side; keep save off the Git side and copy into the working file working.
3. Register the Git revision command and the ref QuickPick.
4. Add folder scan, pair, counts and the QuickPick; open a pair through `DiffPanel.open`.
5. Add Markdown/JSON export with `showSaveDialog` and `workspace.fs.writeFile`.
6. Add focused unit/integration tests for ref mapping, folder pairing and export.
7. Update the diff user guide and changelog.
8. Run focused tests, then the full gates.

Rollback: remove the new commands/provider/export; the existing diff panel stays.
