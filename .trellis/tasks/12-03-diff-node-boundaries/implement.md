# Implementation plan — node-owned diff hunks

## 1. Block metadata

- Extend the synthetic diff builder to return `DiffNodeBlock[]` with each node's header/close lines, kind and parent.
- Keep the existing `rowLine`/keys maps for selection and edits.
- Unit-test the block ranges for adjacent containers, nested containers, parameters and added/removed nodes.

## 2. Boundary-anchor spike

- Insert a unique identical separator line per node boundary in both diff texts; hide it in both editors.
- Build a fixture: container A has a changed parameter, container B is unchanged directly after A; capture `getLineChanges()`.
- Repeat with A/B added and removed.
- Pass: each change is contained by one node block; copy/navigation ranges do not include the next header; folding/sticky still work.
- Fail: proceed to the per-node renderer.

## 3. Implement the chosen path

### Anchor path

- Keep the separators in the builder with a hidden decoration/area in both editors.
- Clamp any remaining merged change to the owning block for navigation/copy and hunk actions.
- Add regression assertions for the hunk ranges.

### Renderer path

- Replace built-in diff hunk rendering with two synchronized editors.
- Apply `DiffRow.status`/`DiffChange` line and word decorations from the node block map.
- Route copy/navigation through node ranges.
- Preserve folding, sticky, swap, merge and copied-row markers.

## 4. Tests

- Model/block unit tests.
- Diff page/preview fixture: change in A with B following; hunk range stops before B.
- Added/removed B full-block test.
- Parameter one-row and short-name header tests.
- Copy/navigation target tests.
- Existing diff suites and gates.

## 5. Gates

1. `npm run check-types`
2. `npm run lint`
3. `npm test`
4. `npm run engine:smoke`
5. `npm run rust:test`

## Rollback

- Anchor path: remove separators/clamp and return to Monaco line changes.
- Renderer path: restore `createDiffEditor` and the existing `getLineChanges()` navigation; the semantic model is unchanged.
