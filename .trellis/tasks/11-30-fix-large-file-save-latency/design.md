# Design: save latency on large ARXML files

## Measured baseline

Engine, `H:\workspace\sample\arxml\all-cases.arxml` (20,977,156 chars, 20 MiB):

| Operation | Time |
|---|---|
| `doc.open` (parse) | 1.75–1.83 s |
| `doc.update` value edit | 34–35 ms |
| `doc.update` structural edit | 1.95–2.00 s |
| `doc.rows` for the whole document | 0.61 s (42.5 MiB of JSON) |

## Root cause

A save costs **two full parses of the same file**:

1. **Editor path.** A parameter value edit is already incremental (~35 ms). A short-name or
   structural edit re-parses in the engine (~1.95 s) and is inherent to today's model; it is not
   this task's target.
2. **Index watcher.** `IndexService` watches `**/*.arxml` with a 250 ms debounce. Every save
   fires `onDidChange` and `reindexFile` re-reads and fully parses the same 20 MiB file (~1.8 s),
   even though a parameter value cannot change the index projection (`packages`, `elements`,
   `references`, `definitions`).

The second parse is pure waste on the common save and is the latency the user feels after the
file write.

## Decision

Suppress the save-triggered reindex when the only change since the last index is a parameter
value edit. Structural edits, creates, deletes and external writes keep the current reindex.

## Contract

- `IndexService.markProjectionStable(uri)` records a one-shot, 2 s mark.
- `IndexService.schedule(uri)` consumes the mark and skips the reindex only when the mark is
  live **and** `this.index.file(key)` already exists. An unknown file is always reindexed.
- `EcucEditorProvider` tracks `session.indexStable`, updated from every `EngineRowPatch`:
  true only when the patch is non-structural and every changed row has `kind === 'parameter'`.
- On `onWillSaveTextDocument`, after `flushBeforeSave` settles, the provider calls
  `markProjectionStable(document.uri)` when `session.indexStable` is true.

## Why this boundary

- `IndexService` owns the watcher and the skip policy; it is the only place that knows whether a
  file is indexed.
- `EcucEditorProvider` owns edit classification; only it knows whether a change can alter the
  index projection.
- No engine or protocol change, so the engine baseline and byte output are untouched.
- Reference-target edits are excluded because the patch row kind must be `parameter`, so a
  reference change still reindexes.

## Compatibility and risks

- Mark set on will-save, before the disk write; the watcher debounce (250 ms) makes the order
  safe. If the event is missed, the 2 s TTL expires and the next change reindexes.
- Unknown/never-indexed files are reindexed, so opening and saving a file the index has not seen
  still publishes it.
- Structural edits leave `indexStable` false, preserving today's behavior and the index accuracy.
- No persisted state; rollback is deleting the mark call.

## Out of scope

Incremental structural re-parse (~1.95 s) and the initial open parse (~1.8 s). Both are measured
here so a later change has a baseline, but they are not part of this fix.
