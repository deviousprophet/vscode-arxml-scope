# Design: large-file open warning

## Current flow

`resolveCustomTextEditor` calls `gateReason(text, path)`. Over 20 MiB it warns and
runs `vscode.openWith(..., 'default')`, handing the file to the raw text editor.
`diffPanel` uses the same gate. The 20 MiB value came from a pre-Rust memory probe
and is now both stale and too strict.

## New behaviour

The size check becomes an **open-time warning**, not a gate.

```ts
type OpenWarning = 'none' | 'large' | 'hard';

interface OpenSizeDecision {
  warning: OpenWarning;
  bytes: number;
  limit: number;
  message: string;
}
```

`src/core/ecuc/documentSize.ts` owns the pure decision:

- `softLimitBytes` from `arxmlScope.ecuc.largeFileLimitMB` (default 20).
- `hardLimitBytes` a constant at 50, the VS Code text-document sync ceiling.
- `decisionFor(bytes, settings)` returns `none`, `large` or `hard`.
- It never returns `blocked`.

The host provider runs the decision when the custom editor resolves:

- `none`: open as today.
- `large`: show a warning modal naming the size and the soft limit.
- `hard`: show a stronger warning naming the hard limit.
- Actions: `Open Anyway` and `Open in Text Editor`. Dismissing shows a small
  webview notice page with the same two actions, so the user can still force it.
- `Open Anyway` continues with the normal editor path. No feature is disabled.
- `Open in Text Editor` is the only path to `vscode.openWith(..., 'default')`.

The warning is evaluated once per `resolveCustomTextEditor` call. Edits, refreshes
and settings changes do not re-show it.

## Separation from indexing and validation

`IndexService` keeps `arxmlScope.index.maxFileSizeMB`, and validation keeps its
own configuration. The open warning reads only its own setting and never calls
into either service to change behaviour.

- Below the index limit: indexed and validated as today, warning or not.
- Above the index limit: unindexed for the existing reason, warning or not.
- Validation and cross-file rules are unchanged by the warning.

## Diff

`diffPanel` uses a diff-specific decision with its own threshold (proposed 50 MiB
per side). Over the threshold it warns and allows `Open Anyway`; it never calls
the text editor automatically. The diff path is otherwise unchanged.

## Measurement

The opt-in capacity harness opens the real provider + engine at 20 MiB and
50 MiB and records host RSS, peak, engine memory, row count and first paint.
The result sets the default soft limit and the warning wording ("expect roughly
N MiB"). It does not add a block: the user can always bypass.

Files above 50 MB do not reach the extension on this VS Code build; the hard
warning is ready for hosts that deliver the document, and the platform limit is
documented.

## Compatibility and rollback

- The refusal becomes a warning; users who never exceed the threshold see no
  change.
- The text editor is still available, but only by explicit choice.
- Reverting the change restores the old refusal and automatic text fallback.
- Existing tests that expect a refusal are replaced with warning/bypass tests.

## Tradeoffs

- A warning plus bypass puts the memory decision in the user's hands. That is the
  requested behaviour, and it matches VS Code.
- Keeping indexing and validation independent avoids a second, surprising limit.
- The editor still materialises all rows; the measurement documents the cost, and
  windowed rows remain a separate future change if needed.
