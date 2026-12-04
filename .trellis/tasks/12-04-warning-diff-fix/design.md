# Design: warning removal and large diff frames

## Warning removal

The custom document now handles every size, so the open-time warning is obsolete:

- Delete `src/webview/largeFileNotice.ts` / `.css` and the notice shell.
- Delete the notice protocol members and the `largeFileNotice` page entry.
- Delete `arxmlScope.ecuc.largeFileLimitMB` and the editor `decisionFor` path.
- `resolveCustomEditor` goes straight to `startEditor` after the ECUC gate.
- Keep `documentSize.ts` only for the separate diff warning.
- Keep the text editor as an explicit `Open With` target.

## Invalid frame

`engine sent an invalid frame` comes from `EngineClient.nextFrame` when the frame
length is not a valid protocol payload. The reproduction must cover:

1. Two ~20 MB texts opened with `doc.open`.
2. `diff.compute` with semantic matching.
3. `diff.search`.

If the current engine succeeds, the failure is a stale development bundle or a
mismatched engine binary; the fix is the rebuild/reload proof plus a regression.
If it reproduces, the likely causes are:

- a diff chunk larger than `MAX_FRAME` (engine should split by bytes, not only row
  count),
- a header/body length mismatch in `write_frame`/`write_chunked_json`,
- a concurrent writer or a partial frame after an engine failure.

The engine should cap each streamed chunk by encoded bytes and the host must keep
`payloadLength >= 2 + headerLength`. Add a regression using a generated 20 MB
fixture with a small difference.

## Compatibility

No persisted data or document format changes. The warning removal only changes
the open path; the diff warning stays. The frame fix must not change diff rows.

## Rollback

Restoring the warning files/setting or the previous engine chunking restores the
old behavior; no data migration is involved.
