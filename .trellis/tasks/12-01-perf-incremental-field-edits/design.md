# Design: incremental field edits and index projection

## Field classifier

- `field_target(start, end)` walks the node index's innermost entry and checks, in order:
  - the parameter/reference **value** range (existing `value_target`);
  - the node's **short-name** range;
  - the node's **definition-ref** range.
- It returns the node id, the field kind, the model range and the decoded new text context.

## Apply

- Replace the text and shift ranges by the delta, reusing the existing `SourceText`/index helpers.
- Mutate the model field:
  - value: the display value (existing `set_display_value`);
  - short name: the node's `short_name`;
  - definition ref: the node's `definition_ref`.
- Rebuild `index = build_node_index(&model)` and `rows = build_rows(&model, &options)`. This is O
  (nodes/rows) and does **not** re-scan XML.
- Diff the previous and next row stores into one `Patch` using the existing prefix/suffix helper.
- A short-name edit changes path-derived ids; rebuilding the index produces the new ids, and the
  provider's existing `nextNodeId` prediction remaps the selection. Tests must cover the remap.
- A definition-ref edit changes the row label (definition last segment), type and definition meta;
  the row rebuild handles all three.
- Keep `apply_value_edit` as the fast path when the measurement shows the row rebuild is slower for
  a single value; otherwise use the unified path for all three fields.

## Structural changes

- Changes outside the three field ranges keep the current full re-scan.
- The second parse is removed by the index projection below, not by making add/delete incremental.

## `doc.index` projection

- New chunked engine request returning the `FileIndex` shape (`uri`, `packages`, `elements`,
  `references`, `definitions`) built from the open document's model — a projection, not a parse.
- `EngineSupervisor.indexProjection(uri)` finds the open document and returns it with its revision.
- `IndexService.reindexFile` uses the projection for an open document with a newer revision than the
  index entry; otherwise it reads from disk as today.
- The value-save stable guard from the base branch still applies first; the projection is the
  structural-save path.

## Risks and limits

- Rebuilding rows for the 20 MiB sample is unmeasured; measure it before choosing the unified path.
  If it exceeds the target for a value, keep the value fast path.
- ID remapping is the riskiest part; the predicted-id mechanism already exists and must be tested.
- Same-file rows that show the renamed path are rebuilt, so they follow the new name.
- A rename does not rewrite references in other files; that matches today.
- Projection and disk index must agree; test the same file through both paths.

## Rollback

- Route a field back to the full re-scan by removing it from `field_target`.
- Remove the projection and the index falls back to disk reads. No persisted state.
