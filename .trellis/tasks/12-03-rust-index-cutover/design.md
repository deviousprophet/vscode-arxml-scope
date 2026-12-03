# Design: Rust-owned workspace index

## Current state

`IndexService` owns a `WorkspaceIndex` and mirrors file contributions into the
engine through `EngineWorkspace`. The TypeScript index is still the source for:

- ECUC row definition metadata (`definition`, `definitionCount`, followable)
- hover, links and document symbols (synchronous providers)
- validation (`validateWorkspaceSlices(index)`, line starts)
- the replay snapshot after an engine restart
- fallback answers when an engine request fails

`rust/arxml-core/src/ecuc/rows.rs` already says the definition fields are added by
the host. `rust/arxml-engine/src/main.rs` has `index.file` (parse one file) and the
workspace query ops, but no bulk row annotation or diagnostics.

## Target shape

```text
VS Code host                          Rust engine
-----------                           -----------
file watcher / editor changes  --->   index.load(uri, text)      parse + upsert
ECUC panel rows                <---   doc.rows                  rows + definitions
hover / links / definitions    --->   index.*                   queries
references / symbols           <---   (existing ops)
validation pass                --->   index.snapshot             FileIndex[] projection
                               <---   diagnostics (TS rules)    validated in host for now
engine restart                 --->   index.load(replayed URIs)  no host index snapshot
```

One owner: the engine's `WorkspaceIndex`. The host may hold transient protocol
payloads and a `Set<string>` of indexed URIs, but no queryable index.

## Engine changes

### Row annotation

Add a definition lookup to row building. The engine already owns the workspace, so
`ArxmlEngine::rows` passes `|definitionRef| self.workspace.definition_entry(...)` to
the row builder (or annotates the serialized rows before streaming). The fields are
the same `DefinitionInfo` shape B2a already returns; no new protocol shape.

This removes the host's per-row `DefinitionLookup` and keeps rendering synchronous.

### Bulk load

Replace the host-side parse plus `index.upsert` pair with:

- `index.load` `{uri}` body `text` -> parse, upsert, return `{stats}`.
- `index.loadMany` `{files: [{uri, text}]}` -> full replace for a workspace rebuild.

`index.file` may stay as a pure parse helper for tests, but the host must not use
it to build its own index.

### Snapshot for validation

Add `index.snapshot` returning `FileIndex[]`. This is a read-only projection of
engine state, not a second index. Validation continues to run the existing
TypeScript rules over that projection, including line starts. The snapshot is
released after the validation pass.

If profiling shows the snapshot dominates memory or latency, replace the rule pass
with a Rust `index.diagnostics` op. That is a later step, not required by the first
cutover.

### Restart replay

`EngineWorkspace` keeps a `Set<string>` of indexed URIs. On a process change it
reloads those URIs by re-reading their text (open documents use
`TextDocument.getText()`), then calls `index.loadMany`. The replay no longer calls
`IndexService.fileList()` or a TypeScript index.

## Host changes

- `IndexService` loses `WorkspaceIndex`, `workspaceIndex`, and the sync query
  methods. It exposes engine-backed async methods and a change subscription.
- `DefinitionLookup` is no longer supplied by the host; rows arriving from
  `doc.rows` already carry it.
- `textFeatures` makes hover, links and symbols async; they call the engine.
- `validationService` requests `index.snapshot` and passes the projection to the
  existing rule pass. Line starts come from the snapshot.
- `engineAnswer` and `fallbackWarningLogged` are deleted. Engine failure surfaces
  through the existing engine health state and is reflected in the status bar.
- `src/core/index/workspaceIndex.ts` and `indexBuilder.ts` are deleted. Keep
  `indexModel.ts` types and any pure helpers still used by protocol or validation.
  `definitions.ts` is deleted after its last host use moves to the engine.

## Failure behaviour

There is no workspace fallback. When the engine is unavailable:

- `IndexService` reports the engine state; navigation and validation return
  unavailable rather than stale data.
- ECUC panels keep the existing degraded-panel behaviour for document rendering,
  but workspace-derived fields and diagnostics are absent until recovery.
- The engine health path already drives restart and quarantine; the cutover only
  removes the parallel index.

## Performance gate

The cutover must not ship a slower only path. Before deleting the TypeScript
index:

1. Profile the 54 MiB benchmark: parse, workspace build, lookup build, retained
   heap. Current: 2,151 ms build (1,967 ms parse) and 164.12 MiB retained.
2. Reduce retained state: one element store, interned/shared path strings, lookup
   maps of indices instead of cloned keys, no duplicate `FileIndex` + lookup
   copies. Target: 36 MiB.
3. Reduce parse cost: allocation-free spans, streaming element production, avoid
   building a full XML tree if the tokenizer can feed the index directly. Target:
   400 ms.
4. Re-run `npm run benchmark:index` and record the numbers before deletion.

If either target is missed, stop at that checkpoint and report. Do not delete the
TypeScript fallback to hide the regression.

## Compatibility and rollback

- Protocol additions are additive (`index.load`, `index.loadMany`,
  `index.snapshot`); existing ops stay until the host stops calling them.
- Keep the TypeScript index on the branch until the performance and correctness
  checkpoints pass. The deletion commit is the rollback point: revert it to restore
  the previous fallback.
- The public extension surface does not change: same commands, same editor, same
  diagnostics. Only the owner of the index changes.

## Tradeoffs

- Keeping validation in TypeScript with an engine snapshot avoids a large rule port
  now, but the snapshot temporarily duplicates element data during a validation
  pass. A Rust diagnostics op is the long-term answer.
- Making hover/links/symbols async adds an engine round trip per request. The
  engine is local and the queries are indexed; this is preferable to retaining a
  second index. Providers already have async definitions/references.
- No fallback means an engine outage makes workspace features unavailable. That is
  the same standalone-engine contract the document path follows; it is explicit
  and recoverable rather than silently divergent.
