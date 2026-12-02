# Design — instance-scoped multiplicity and cross-file copy reconciliation

## What the current code does

`src/core/validation/validate.ts` already keys occurrences by:

- container: `container|file|parentPath(path)|definitionRef`
- parameter: `parameter|file|sourcePath|definitionRef`
- reference: `reference|file|sourcePath|definitionRef`
- module: `module|file|definitionRef`

Synthetic cases with two different parent containers, the same child short name under different grandparents, the same parent short name under different modules, and parameters directly under two modules all pass. So the reported false positive is not the simple parent shape. The reproduction step must capture which of these is true in the real file:

1. The two parent instances produced the **same `path`** in the index.
2. The same instance was indexed twice (duplicate declaration or copy).
3. Two files were merged under one file identity.
4. The visible diagnostic is `duplicateShortName`, not `multiplicity`.

The first test must assert the real `IndexElement` fields (`path`, `sourcePath`, `file`, `shortName`, `definitionRef`) and the resulting group key before the fix.

## Duplicate declaration de-duplication

The multiplicity key stays keyed by the parent instance and definition. The element list is de-duplicated by the identity of the **declaration**:

```
file + range.start + kind + definitionRef
```

- The workspace index can contribute the same element twice after an incremental update or split parse; that is one instance and must count once.
- Two separate XML declarations with the same short name have different ranges and still count twice; `duplicateShortName` reports the real duplicate.
- References use the same declaration identity (`file + range.start + definitionRef + sourcePath`).
- Modules keep their per-file, per-definition scope.

## Identity model

Make parent identity explicit and collision-free:

```ts
function parentInstanceKey(element: IndexElement): string | undefined {
  const parent = element.kind === 'container' ? parentPath(element.path) : element.sourcePath;
  return parent === undefined || parent === '' ? undefined : parent;
}
```

- A container's multiplicity parent is the **full instance path of its parent**, not its definition path.
- A parameter/reference parent is its owning container/module path.
- If the path is missing, skip the element for multiplicity instead of grouping at `''`; grouping all pathless elements is a false-positive source.
- Module occurrences stay per file.

## Cross-file copies

Before counting, group **path-bearing elements** by `kind + path` across files. A group with more than one file is classified as:

1. **Identical copy** — every `contentHash` is equal. Hide it entirely: no multiplicity, no duplicate, no conflict. This is the user’s “same config content exists cross files” case.
2. **Split copy** — the descendant path sets are disjoint (one file contributes one part, another file another). This is the existing split-file case; hide it.
3. **Conflicting copy** — a descendant path (or parameter/reference identity) exists in more than one copy with different content. Report one conflict for the container path and list the other locations as related diagnostics.

### Descendant signature

For a path-bearing element, build a signature map keyed by descendant identity:

- nested container: `container:<path>` → `contentHash`
- parameter: `parameter:<sourcePath>:<definitionRef>:<shortName>` → `value`
- reference: `reference:<sourcePath>:<definitionRef>:<shortName>` → `targetRawPath`

The signatures let the pass distinguish split children from conflicting children without text comparison.

### Effect on multiplicity

- Identical and split copies are removed from the multiplicity input (keep one logical representative, or skip the duplicates).
- Conflicting copies are also removed from multiplicity; the conflict diagnostic replaces a misleading “occurs N times” message.
- Same-file duplicates are untouched: two siblings under one parent still count.

## Diagnostic

Reuse the existing `duplicateShortName` rule (already an error) for a content conflict, with a conflict-specific message and related locations:

```
SHORT-NAME "X" for <path> has conflicting copies in N files.
```

Reusing the rule avoids a new settings/UI surface for one outcome. If review prefers a distinct `duplicateConflict` rule, add it to `DiagnosticRule`, `DIAGNOSTIC_RULES`, `DEFAULT_SEVERITIES`, settings docs and filter tests; that is a larger change and is not required by the acceptance criteria.

When `crossFileRules` is `never`, no cross-file conflict is reported; identical/split copies still stay hidden.

## Why this addresses both reports

- **False multiplicity across parents:** the group key is the full parent instance path; a missing path is skipped rather than collapsed into a shared empty key. The reproduction test pins the real path shape.
- **Identical cross-file content:** content hashes classify it as a copy and it never reaches the multiplicity or duplicate path.
- **Same container with conflicting values:** descendant signatures detect the differing value and emit one conflict diagnostic instead of a count.
- **True duplicates:** siblings under one parent still increment multiplicity.

## Compatibility / risks

- `contentHash` currently exists only for modules/containers; the descendant signature supplies the parameter/reference comparison.
- Split-file semantics are preserved: disjoint children are complementary, not conflicting.
- The reconciliation pass is linear in elements with maps and hash sets; no XML re-read.
- The rule is severity-configurable through the existing validation settings; reusing `duplicateShortName` keeps that surface stable.
- Rollback is confined to the validation stage and its tests; the index builder is unchanged unless the reproduction proves a path-construction bug.

## Verification shape

- A fixture from the reported file, or the synthetic matrix if it cannot be shared.
- Unit tests for: different parents, same parent with different-named children, duplicate declaration, shared child definition, parameters, references, identical copies, split copies, conflicting copies, `crossFileRules: never`.
- Run `check-types`, `lint`, `test`, `engine:smoke`, `rust:test` after the focused validation suite.
