# PRD — Workspace-scale index: incremental every step, never repeat work

## Problem

The project workspace is very large: many `*.arxml` files across many SW packages.
Today the index pipeline redoes finished work on every trigger:

- discovery returns every match at once (`vscode.workspace.findFiles('**/*.arxml')`),
- the host reads **all** file texts into one array before the engine sees any
  (`IndexService.readRebuildTexts`),
- every rebuild re-reads every file (`runRebuild` → `collectRebuildFiles`),
- every engine restart replays every indexed file from disk
  (`EngineWorkspace.replay` → `reloadTexts` → `loadMany`).

## Product rule (from the reporter, 2026-12-16)

> It must work at 100 MB files and a very large workspace. Long run time is
> acceptable. Doing the same work twice is not.

So the acceptance criterion is **monotonic progress**, not speed: a second build
after one file changed must cost one file, a restart must not re-read the world.
Absolute latency is recorded for information, never used as the gate.

## Scope

1. **Per-file incrementality across builds** — a rebuild parses only files whose
   stamp (mtime, size, content hash) changed; deletions and renames apply as
   removals; unchanged files are never re-read.
2. **Restart without re-reading the world** — the host persists the per-file
   `FileIndex` projection; on engine restart it restores from that cache (the
   existing `index.upsert` op already accepts a serialized `FileIndex`, no text),
   then verifies stamps in the background and re-parses only mismatches.
3. **Bounded memory** — the host never holds every file's text simultaneously;
   discovery and reading run in windows, and window size is named in the task.
4. **Progress and cancellation** — the build reports files done / total and can
   be cancelled; a cancelled or failed build leaves the previous index intact.
5. **Freshness** — an answered lookup never uses a projection older than the file
   stamp it claims; a watcher event supersedes a cached entry.

## Acceptance criteria

- Build #2 after editing exactly one file reads and parses exactly one file
  (asserted by counting reads and engine loads; test with a synthetic workspace).
- Engine restart after a full build issues **zero** text reads for unchanged files
  and restores the same `stats()` as before the restart.
- A restart where 3 files changed on disk repairs exactly those 3.
- Peak host memory during a build is bounded by the window size, not by total
  workspace bytes (measured, number recorded in `implement.md`).
- Deleting, renaming and excluding a file converge to the same index as a clean
  build (asserted against a from-scratch build).
- Cancelling a build mid-way keeps the previous index usable and the next build
  resumes without redoing completed files.
- The 100 MB single-file case stays correct: it is skipped by the background index
  at the default `maxFileSizeMB` and indexed through the open-document projection;
  raising the setting must not break incrementality or memory bounds.
- Cross-file features answer from the incremental index exactly as from a clean
  build (definitions, references, resolve target).
- Gates: `npm run check-types`, `npm run lint`, `npm test`, `npm run engine:smoke`,
  `npm run rust:test`.

## Out of scope

- Absolute speed targets; parallel-engine redesign.
- Liveness of validation and the interactive lane (owned by
  `12-16-index-validation-liveness`). This task assumes that child landed.
- Incremental parse inside one file (owned by `12-16-incremental-parse-resync`).
- Index semantics (what an element/reference/definition is).

## Dependency

After `12-16-index-validation-liveness` (it removes the notification
amplification this task would otherwise measure), and it can proceed in parallel
with the wave-2 children. It does not block them.
