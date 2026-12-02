# Scope ECUC multiplicity by container instance and reconcile cross-file copies

## Goal

Multiplicity must describe the **same container instance**, not unrelated containers that happen to share a definition. Identical configuration content copied across files must not be reported. Only a real conflict — the same container path carrying different content — should be a problem.

## Reported Case

A parameter or container definition with upper multiplicity `0..1` appears once under each of two different parents. The parents may have different short names, or the same child short name under different upper-level parents. Both usages are valid, but the index reports that the value occurs twice in the same file.

The current `main` already keys multiplicity by the full parent instance path, and synthetic cases with different parents (including the same child short name under different grandparents and the same parent short name under different modules) pass. The bug must therefore be one of:

- the index produced the same path for two different parent instances (path construction/copy collision),
- the two values actually share one parent,
- the same XML instance was indexed twice or split across copies,
- a different diagnostic (for example `duplicateShortName`) was mistaken for multiplicity.

The first implementation step is to reproduce with a real file or a reduced fragment and capture the actual `IndexElement.path`, `sourcePath`, `file`, and multiplicity group key. The fix must also be defensive for duplicate index entries, because a repeated declaration of the same instance must not become a second multiplicity count.

## Requirements

- Count container/parameter/reference multiplicity only among occurrences under the **same parent instance path** and for the **same definition reference**.
- A duplicate index entry for the **same declaration** (same file, range, kind and definition) must count once; it is the same instance, not a second occurrence.
- Two distinct XML declarations with the same parent and short name remain a real duplicate/multiplicity case; do not hide them.
- Different parent containers that each contain one occurrence must never be summed, even when the child uses the same definition and the same short name.
- Modules keep their existing per-file scope.
- Cross-file content:
  - identical copies of the same container path (same normalized subtree) produce **no** multiplicity, duplicate or conflict diagnostic,
  - copies of the same container path with **different content** produce one conflict diagnostic with related locations,
  - identical copies must not inflate a multiplicity count.
- Same-file duplicates keep the existing duplicate/conflict behavior.
- Respect the existing `arxmlScope.validation.crossFileRules` mode: when cross-file rules are `never`, do not report cross-file conflicts.
- Preserve existing validation for genuinely repeated siblings under one parent.
- No false diagnostic for an absent optional (`0..1`) child under a parent that does not have it.

## Acceptance Criteria

- [ ] A fixture with two different parent containers, each containing one child of the same `0..1` definition, produces no multiplicity complaint.
- [ ] A parameter with the same short name under two different upper-level parents produces no multiplicity complaint.
- [ ] The same parent short name under two different modules produces no multiplicity complaint.
- [ ] Two declarations of the same instance (same file, range and definition) count once and do not become a second multiplicity occurrence.
- [ ] The same fixture with two different-named children under **one** parent still reports multiplicity.
- [ ] Two files with identical copies of the same container produce no problem.
- [ ] Two files with the same container path but different values produce exactly one conflict diagnostic pointing at both locations.
- [ ] A parameter/reference repeated under two different parents is not summed.
- [ ] The reported real-world false positive is reproduced as a test before the fix and is green afterward.
- [ ] `npm run check-types`, `npm run lint`, `npm test`, `npm run engine:smoke`, `npm run rust:test` pass.

## Open Input Needed

A minimal ARXML (or the relevant module/container fragment) that currently produces the false positive, so the first test captures the real index shape rather than a guessed one. If it cannot be shared, the synthetic matrix above is the fallback.

## Out Of Scope

- Changing ECUC multiplicity semantics or default severities beyond the new conflict rule.
- Index UI/navigation changes.
- Unrelated validation rules.
- Cross-file conflict rules for a `crossFileRules: never` workspace.
