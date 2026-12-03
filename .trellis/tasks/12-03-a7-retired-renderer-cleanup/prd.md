# A7 retired renderer and tooling cleanup

## Goal

Leave one product renderer and remove the retired editor path and its tooling exceptions.

## Requirements

- Remove editorViewer.ts and its tests or move the parts still used.
- Fix the .fallowrc.json entry.
- Update the editor guide and any references.
- Confirm the Monaco editor page is the only product renderer.

## Acceptance Criteria

- [ ] No product path imports the retired renderer.
- [ ] .fallowrc.json has no stale entry.
- [ ] Docs and tests match the single renderer.

## Dependencies / Notes

- Lightweight: PRD-only; no design/implement required.

- Parent: v0.15.0 release.
- TypeScript core cleanup does not include the index or validation ports.

## Out Of Scope

- Deleting shared helpers still used by the Monaco page.
- A renderer rewrite.
