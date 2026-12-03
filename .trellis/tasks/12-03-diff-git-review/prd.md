# Diff against a Git revision, folder compare and export

## Goal

Add review workflows on top of the existing ARXML diff: compare the current file against a Git revision, compare two folders, and export the current diff summary. This is pulled forward from the plan's v0.19.0 review workflows at the user's request.

## Requirements

- Git revision compare:
  - command on an open ARXML file;
  - choose HEAD, a branch, tag or commit;
  - read the file at that revision and open the existing diff with the Git side read-only;
  - label the panes with the ref and the relative path;
  - never write to the Git side; copying into the working file remains allowed;
  - clear errors for no repository, invalid ref and a path missing at the ref.
- Folder compare:
  - choose two folders;
  - scan `.arxml` files recursively and pair by relative path;
  - report changed, added, removed and unchanged counts;
  - let the user pick a changed pair and open it in the existing diff;
  - no new webview if a QuickPick summary is sufficient.
- Export:
  - export the current diff summary and changed rows to Markdown and JSON;
  - use a save dialog; cancel is a no-op;
  - no active diff produces a clear warning.
- Preserve the existing two-file compare, semantic/strict matching, merge, copy and save behavior.

## Acceptance Criteria

- [ ] Compare the active file against HEAD and a named branch/tag; the Git side is correct and read-only.
- [ ] A missing repository, invalid ref or missing file produces a clear message and no broken panel.
- [ ] Folder compare reports the correct changed/added/removed counts and opens a selected pair.
- [ ] Markdown and JSON exports contain the summary and changed rows; the saved files are valid.
- [ ] Existing two-file compare, merge and copy tests stay green.
- [ ] Focused tests cover Git ref/path mapping, folder pairing and export serialization.
- [ ] `npm run check-types`, `npm run lint`, `npm test`, `npm run engine:smoke`, `npm run rust:test` pass.

## Dependencies / Notes

- Parent: v0.15.0 release.
- Reuse `src/host/diffPanel.ts`, `src/commands.ts` and the existing diff model.
- Pulled forward from the plan's v0.19.0; this enlarges v0.15.0 and is not part of the Rust index.
- Open decisions: Git CLI versus the VS Code Git extension API; QuickPick versus a dedicated folder summary; default export format.

## Out Of Scope

- Full Git history browser, PR review comments, inline annotations or three-way merge.
- Non-ECUC files and non-ARXML text compare.
- Changing the diff model or the Rust engine.
