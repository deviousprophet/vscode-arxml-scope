# Implementation plan — instance-scoped multiplicity and copy conflicts

## 1. Reproduce before changing grouping

- Add the reported ARXML (or a reduced fragment) as an index/validation fixture.
- Assert the actual `IndexElement` values: `kind`, `path`, `sourcePath`, `file`, `definitionRef`, `contentHash`.
- Print/assert the multiplicity group key for the reported child.
- If the current group key is already correct for that shape, stop changing multiplicity and treat the defect as the missing copy-conflict/duplicate behavior below; keep the regression test.

Validation: the new test fails on the current code for the reported reason, not for a guessed one.

## 2. Parent identity and duplicate declarations

- Keep the existing parent-instance keys (container parent path; parameter/reference source path; module per file).
- De-duplicate the element list by declaration identity: `file + range.start + kind + definitionRef`.
- De-duplicate references by `file + range.start + definitionRef + sourcePath`.
- Skip elements with a missing parent path instead of grouping at an empty key.
- Two separate XML declarations with the same name keep different ranges and still count.

Validation: two different parents, one child each, no multiplicity; the same child name under different parents; same parent name under different modules; an exact duplicate declaration counts once; separate duplicate declarations still report.

## 3. Copy reconciliation pass

- Add a pass over `flattenWorkspace` elements/references before `groupMultiplicityElements`.
- Group path-bearing elements by `kind + path`.
- Build the descendant signature map for each group member:
  - nested containers by full path → `contentHash`,
  - parameters by `sourcePath + definitionRef + shortName` → `value`,
  - references by `sourcePath + definitionRef + shortName` → `targetRawPath`.
- Classify:
  - all `contentHash` equal → identical copy,
  - descendant path sets disjoint → split copy,
  - otherwise any shared identity with a different value/hash → conflict.
- Return a set of copy/conflict paths (or element identities) and the conflict groups for diagnostics.

Validation: unit fixtures for identical, split and conflicting copies.

## 4. Feed multiplicity the logical instances

- Skip duplicate elements belonging to identical/split copies when building groups; count one logical instance per path.
- Skip conflicting copies from multiplicity; the conflict diagnostic replaces the count.
- Leave same-file and single-file elements untouched.

Validation: cross-file copies do not inflate a `0..1` count; two siblings under one parent still report.

## 5. Conflict diagnostic

- Reuse `duplicateShortName` with a conflict-specific message and related locations, or add `duplicateConflict` if review chooses the separate rule.
- Respect `crossFileRules: never` (no cross-file conflict).
- Preserve `duplicateShortName` for same-file duplicate paths.

Validation: one diagnostic with both locations; no diagnostic for identical/split copies; `never` suppresses it.

## 6. Tests

Extend `src/test/core/validation.test.ts` (and the index builder fixture helper if needed):

- reported false positive fixture,
- different parent containers with the same child definition,
- same parent with two different-named children still reports multiplicity,
- duplicate declaration of the same parent/definition/name counts once and is covered by `duplicateShortName`,
- parameters and references under different parents,
- identical cross-file copies,
- split copies with disjoint children,
- conflicting copies with a differing parameter/reference value,
- `crossFileRules: never`.

## 7. Gates

1. `npm run check-types`
2. `npm run lint`
3. `npm test`
4. `npm run engine:smoke`
5. `npm run rust:test`

## Rollback points

- Step 2 is isolated to key construction.
- Step 3 adds a validation-only pass; remove it to restore today’s duplicate behavior.
- The index builder is untouched unless the reproduction proves a path bug; that change, if needed, must have its own builder-level regression test.
