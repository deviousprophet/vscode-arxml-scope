# Editor Session Diff and Text Provider Code-Spec

> Split from `editor-lifecycle.md` (2026-12-16) so each spec file stays under the context-injection size cap. The editor scenario, supervision, and find/replace contracts remain in `editor-lifecycle.md`.

## Scenario: Compare two ECUC files in the diff panel

### 1. Scope / Trigger

- View type: `vscode-arxml-scope.diff`, created by `DiffPanel.open(context, leftUri, rightUri)`.
- Selection commands:
  - `vscode-arxml-scope.selectAsFirst` (`Select as First File to Compare`);
  - `vscode-arxml-scope.compareToStaged` (`Compare with First File`, guarded by the
    `arxmlScope.hasCompareSelection` context key);
  - `vscode-arxml-scope.compareSelected` (`Compare Two ARXML Files…`, guarded by `listDoubleSelection`).
- The comparison is read-only while merge mode is off. Merge mode is the only write path: the page
  posts `copy` and the host applies one `WorkspaceEdit`. The comparison itself never repairs a
  difference or generates a derived document.

### 2. Signatures

```typescript
// src/host/diffPanel.ts
export class DiffPanel {
  public static readonly viewType = 'vscode-arxml-scope.diff';
  public static open(
    context: vscode.ExtensionContext,
    leftUri: vscode.Uri,
    rightUri: vscode.Uri
  ): Promise<boolean>;
  private static read(uri: vscode.Uri): Promise<vscode.TextDocument | undefined>;
}

// src/core/diff/diffModel.ts
export interface DiffDocument { left: FileLabel; right: FileLabel; leftHeader: DiffHeader; rightHeader: DiffHeader; labels: [string, string]; rows: DiffRow[]; summary: DiffSummary; }
export function buildDiffDocument(
  left: FileLabel,
  right: FileLabel,
  leftRows: readonly EcucRow[],
  rightRows: readonly EcucRow[],
  leftRanges?: RangeLookup,
  rightRanges?: RangeLookup,
  headers?: { left: DiffHeader; right: DiffHeader },
  options?: { semanticMatching?: boolean }
): DiffDocument;
export function diffVisibility(rows: readonly DiffRow[], changesOnly: boolean, contextLines?: number): boolean[];
export function flattenDiffDocument(rows: readonly DiffRow[], options?: { collapsed?: ReadonlySet<string>; visible?: readonly boolean[]; expandedGaps?: ReadonlySet<string>; moduleGaps?: boolean }): DiffDisplayRow[];
export function nextChangeIndex(rows: readonly DiffRow[], visible: readonly boolean[] | undefined, from: number, direction: 1 | -1): number;
export function disambiguatedLabels(a: FileLabel, b: FileLabel): [string, string];
export function compareTitle(left: FileLabel, right: FileLabel): string;

// src/core/diff/wordDiff.ts
export interface WordSegment { text: string; changed: boolean; }
export interface WordPair { left: WordSegment[]; right: WordSegment[]; }
export function diffWords(left: string, right: string): WordPair;

// src/host/webviewShell.ts
export function diffShell(assets: WebviewShellAssets): string;

// src/diffProtocol.ts
export type DiffProviderToWebview =
  | { type: 'document'; document: DiffDocument; semantic: boolean }
  | { type: 'matchModeState'; semantic: boolean }
  | { type: 'error'; message: string };
export type DiffWebviewToProvider =
  | { type: 'ready' }
  | { type: 'matchMode'; semantic: boolean }
  | { type: 'reveal'; side: 'left' | 'right'; key: string };
export function diffMessageType(message: unknown): string | undefined;
export function isDiffProviderMessage(message: unknown): message is DiffProviderToWebview;

// src/core/diff/diffSession.ts
export class DiffSession {
  constructor(left: FileLabel, right: FileLabel, leftSide: DiffPreparedSide, rightSide: DiffPreparedSide);
  document(semantic: boolean): { document: DiffDocument; changed: boolean };
  invalidate(): void;
}

// src/host/navigation.ts
export async function revealRangeInTextEditor(
  document: vscode.TextDocument,
  range: Range,
  options?: { viewColumn?: vscode.ViewColumn; mode?: 'beside' | 'focus' | 'replace' }
): Promise<vscode.Range>;
```

`rowsFor(document)` is the panel's only row builder: `scanEcucValues` → `buildNodeIndex` → `buildRows`
with `sort: 'all'` and `SORT_EXCEPTIONS`; it returns `{ rows, rangeOf, header }`. `rangeOf` reads the
same node index that produced the ids, because `EcucRow` deliberately carries no source range.

### 3. Contracts

1. **First file is a one-shot session stash.** `selectAsFirst` reads the target, applies `gateReason`,
   calls `compare.set(uri)` and tells the user to open the second file. `CompareSelectionStore` is not
   persisted; `set`/`clear` also maintain `arxmlScope.hasCompareSelection`.
2. **Compare validates both sides before creating a panel.** `compareToStaged` requires a stash and
   clears it only after `DiffPanel.open` returns `true`. `compareSelected` takes the clicked file as the
   left side plus exactly one other selected file; a palette invocation with no selection opens a
   two-file dialog. Anything other than exactly two files warns and returns.
3. **Unsaved buffers are compared.** Both sides are read with `workspace.openTextDocument`; a read
   error warns and returns `false`. Both must pass the same `gateReason` as the editor.
4. **The model is deterministic.** Each side is scanned and its rows built with `sort: 'all'` and
   `SORT_EXCEPTIONS`, then `buildDiffDocument` pairs the rows, assigns `status` and recomputes the
   merged pre-order list, `labels` and `summary`.
5. **One static shell, one document payload.** `DiffPanel.open` creates the panel with
   `enableScripts: true`, `retainContextWhenHidden: true` and `localResourceRoots: [extensionUri]`, sets
   `diffShell(...)`, arms the 10 s boot watchdog, and answers `ready` with the current `DiffDocument` on
   the `document` channel.
6. **An edit incrementally updates only the changed side after 150 ms; a mode toggle is not.**
   A change to either URI schedules one queued `refreshNow`; a generation token makes an older async
   refresh stale. Each prepared side stores its engine `docId`, version and last uploaded text. A
   refresh derives one contiguous UTF-16 edit per changed text snapshot and calls
   `engine.updateDocument` for the changed side only; the other side's engine document is untouched and
   `openDocument` is not called on a normal edit. Both sides edited inside one debounce coalesce into one
   update per side, then one `computeDiff` and one `document` post. If an update throws, returns no
   patch or a disk reload replaces most of the buffer, only that side is closed and reopened; a stale
   pass closes any document it just opened and never posts. An applied full-reparse answer still keeps
   that side's doc id and snapshot. A refresh with no text change does no engine work and only reposts
   labels. A `matchMode` request reuses the prepared rows/ranges and the `DiffSession` document cache;
   if either `TextDocument.version` changed it falls back to `refreshNow` instead of showing stale rows.
   Per-side refresh timings and a full-reparse reason are logged through the host log sink. If a side
   stops being ECUC, the last good document stays visible and `error` explains why it stopped updating.
7. **The match-mode toggle acknowledges the click.** The page flips `aria-pressed`/the label, sets
   `aria-busy` and writes a live `Switching to …` status before posting `matchMode`. When the host can
   reuse the displayed document it answers with `matchModeState`; otherwise it posts the changed
   `document`. Both clear the pending state. A failed switch restores the previous mode and posts
   `error`.
8. **Reveal is host-side and side-aware.** The page posts `{ type: 'reveal', side, key }` with the
   **host's original side**: `hostSide` maps the displayed pane through the current swap before posting,
   because the host has no swap state and indexes `row.left` / `row.right` directly. The host finds the
   row by key, takes that cell, maps its range through `revealRangeInTextEditor`, and forces
   `mode: 'beside'` so the diff tab survives `arxmlScope.ecuc.editor.revealMode: 'replace'`.
9. **Swap is display-only.** `displayLeft` / `displayRight` / `displayStatus` re-project a row;
   `hostSide` maps the displayed side back to the host's original side for reveal. The compared
   documents are not rebuilt and the vertical position is not reset. Swap resets horizontal offsets to
   zero in both panes.
10. **The comparison chrome is fixed; the header is content.** The fixed file-name strip sits above
    the shared `VirtualScroll` and never scrolls. Each pane's schema/package lines are the first virtual
    rows: they scroll with the document, are searchable/focusable, and never change the ECUC selection.
    The shorter header is padded with blank rows so the first compared row aligns. One `VirtualScroll`
    owns the vertical surface and the offsets; each pane has its own horizontal bar, and the pane split
    stays fixed. One shared blank `diff-module-gap-row` separates visible module groups after the
    first; it is numbered on both sides and does not change the one-base-row height.
11. **The page owns view state.** Show all / Show diff, Prev diff / Next diff, selection, collapse,
    search and scroll survive a refresh. Search is Enter-only, chunked and cancellable; it never removes
    a row. `nextChangeIndex` wraps and skips unchanged or hidden rows. A changed row may render inline
    word runs for the fields it displays (label, value/target, condition, variant, context) on the
    displayed sides; added/removed rows keep only the full-cell tint, and a search `<mark>` keeps its
    background inside an outlined changed word. One `selectedKey` computes the merged subtree key set,
    so node, brace and annotation rows highlight in both panes; an added/removed row highlights only
    the pane that owns its cell. `contextActive` defaults to true at five rows; `expandedGaps` is
    page-local and resets when a new `document` is installed. Gap rows are not tree nodes and never
    enter `displayIndexByKey` or search/F7 navigation.
12. **Dispose everything.** `panel.onDidDispose` sets `disposed`, disposes the watchdog, clears the
    pending refresh timer and every subscription. In-flight async work checks `disposed` before posting.
13. **A copy is patched, then acknowledged, then tracked.** `applyPlan` applies one `WorkspaceEdit`,
    updates the prepared side's version and skips the document-change refresh; `patchAfterCopy` sends
    the same span to `doc.update` + `diff.patch`, advances the prepared side's text snapshot and posts
    `documentPatch`. The page applies the patch as a line-level model edit and restores both view
    states, so scroll, folds, selection and the sash survive. A failed patch update or refused
    `diff.patch` falls back to `refreshNow` without double-updating the already-applied snapshot, and
    the copy is still acknowledged: the write did happen.
14. **Copied rows are host state, not page state.** After the patch the host records
    `{ keys, start, end, version }` in `copyDirty` (`src/core/copy/copyDirty.ts`) keyed by
    the **target** document URI and posts `copyDirty` (`{ left: string[], right: string[] }`). Row keys
    are bare row ids: a `right:`-prefixed added row is normalized through `sideKey`, so the editor page
    and the diff page decorate the same ids. `copyResult` echoes the click side and key and lets the
    page clear its optimistic pending marker; `error` clears it too. The registry follows document
    events: a change that overlaps a copied span (undo, typing over it) drops that record, a disjoint
    edit shifts its offsets, a save clears the document and a closed buffer forgets it. Every change
    fires `onDidChange`, so both pages re-read the same rows.

### 4. Validation & Error Matrix

| Condition | Behaviour |
|---|---|
| A side cannot be read | One warning naming the file; `open` returns `false`; no panel. |
| A side is not `.arxml` or has no ECUC values | One warning from `gateReason`; no panel. |
| `compareToStaged` has no stash | Warning: select a first file first; no panel. |
| `compareSelected` sees fewer/more than two files | Warning: select exactly two; no panel. |
| A side becomes non-ECUC while open | Last good document stays; `error` banner explains the refresh stopped. |
| A refresh throws | Last good document stays; `error` carries the exception text. |
| One side's buffer is edited | One `updateDocument` for that doc id only; no `openDocument`, one `computeDiff`, one `document` post. |
| Both sides are edited within one debounce | One `updateDocument` per changed side, one shared `computeDiff`. |
| `updateDocument` rejects, returns no patch, or the engine doc is unknown | Close and reopen only the affected side; the other side's doc id and snapshot stay. |
| `updateDocument` answers with an applied full reparse | Keep that side's doc id and update its snapshot; no reopen. |
| A disk reload replaces most of a buffer side | Reopen only that side instead of uploading a whole-buffer edit. |
| A stale refresh finishes after a newer edit | It updates its side's text snapshot but posts no document; the fresh generation diffs the latest text. |
| Panel is disposed during a refresh | Generation check returns; any newly opened replacement doc is closed; nothing is posted. |
| `reveal` key is missing or has no cell on that side | No-op. |
| Reveal source cannot be opened | `error` banner reports the failing side. |
| Search has no matches | `0 / 0` count; no jump. |
| Swap is pressed | Panes re-project; horizontal offsets reset; vertical holds; no re-scan. |

### 5. Good/Base/Bad Cases

- **Good:** `selectAsFirst` on `a.arxml`, then `compareToStaged` on `b.arxml` opens one panel and clears
  the stash. A value change in `b.arxml` saves and triggers one debounced refresh; the changed row keeps
  its selection and scroll position.
- **Base:** two identical files produce zero changed rows; Show diff shows the roots required to
  reach any change (none), and the empty/summary state remains honest.
- **Good:** duplicated container names are paired by content/subtree identity first, so a reordered
  declaration is not reported as add + remove, and a changed duplicate lands on one changed row.
- **Bad:** treating a formatting change or a reordered parameter as a change. Both sides are sorted and
  only the compared fields are diffed; XML layout and annotation text are not compared.
- **Bad:** computing a new comparison on Swap. That changes pairing and scroll; swap must only
  re-project the displayed labels, cells and status.

### 6. Tests Required

- `src/test/extension/compare.test.ts` — stash lifecycle, command guards, two-file selection, gate
  refusals and panel creation.
- `src/test/extension/diffIncrementalRefresh.test.ts` — spied-engine refresh: per-side
  `updateDocument`, coalesced edits, stale generation, affected-side reopen fallback, buffer reload
  reopen and copy patch path.
- `src/test/core/diffPatch.test.ts` — null-shift patch answers leave ranges untouched.
- `src/test/core/diffModel.test.ts` — pairing (content, subtree, sort identity, base id), status,
  merged order, summary, visibility, flattening, next-change wrap, labels/title.
- `src/test/core/wordDiff.test.ts` — tokenizer (whitespace, identifiers, one-character punctuation,
  hex literal, path slashes), LCS, empty sides and adjacent-segment merging.
- `src/test/webview/components/diffView.test.ts` — fixed title strip with a single flex bar, one
  VirtualScroll, two window panes with per-pane horizontal bars, shared content geometry, swap reset,
  header update, optional status, word-colour CSS and the shared module gap row.
- `src/test/webview/page/diffPage.test.ts` — loading state before the first document, toolbar both
  ways, search wiring, display projection, reveal-side mapping, refresh state retention, fixed file
  names outside the scroll surface, header rows as content and search candidates, header padding,
  independent horizontal bars, changed-word runs in both panes, swapped colours, search overlap,
  added/removed rows without word spans, unchanged rows, the one-base-row height including the module
  gap, and no `data-gap`.
- `src/test/webview/findBridge.test.ts` — native find wiring and the shared search bridge.
- `src/test/core/copyDirty.test.ts` — target-side keys, added-row normalization, offset shift, undo /
  edit-over drop, save clear and closed-buffer forget.
- `src/test/core/minimalEdit.test.ts` — the line-level splice a copy patch applies, with exact text
  round trips.
- Reveal is asserted through `reveal.test.ts` / `uxReveal.test.ts`; the source-level `beside` forcing
  is a regression guard, while the real panel behaviour is observed in the Extension Development Host.

### 7. Wrong vs Correct

```ts
// Wrong: a "fix" action that writes the right value into the left file.
await vscode.workspace.applyEdit(new vscode.WorkspaceEdit());

// Correct: the comparison does not write; the page only asks the host to reveal a row.
if (message.type === 'reveal') {
  void reveal(message.side, message.key);
}
```

```ts
// Wrong: rebuild the comparison when the user swaps sides.
onSwap: () => { current = buildDiffDocument(...); }

// Correct: swap is display-only; the host keeps the original side for reveal.
function displayLeft(row: DiffRow): DiffCell | undefined { return swapped ? row.right : row.left; }
function hostSide(side: 'left' | 'right'): 'left' | 'right' {
  return swapped ? (side === 'left' ? 'right' : 'left') : side;
}
```

```ts
// Wrong: send a flat rows payload on the diff's `document` channel.
void panel.webview.postMessage({ type: 'document', rows });

// Correct: the diff protocol posts the whole DiffDocument.
void panel.webview.postMessage({ type: 'document', document: next });
```

```ts
// Wrong: post the displayed side after a swap. The host indexes row.left/row.right directly,
// so the revealed file is the wrong one.
postToHost({ type: 'reveal', side: swapped ? 'left' : 'right', key });

// Correct: map the displayed pane back to the host's original side before posting.
const side = displayLeft(row) ? hostSide('left') : hostSide('right');
postToHost({ type: 'reveal', side, key });
```

## Scenario: Answer text-editor providers from the engine

### 1. Scope / Trigger

`src/host/textFeatures.ts` registers the document-symbol, definition, reference,
document-link and hover providers for `**/*.arxml`. All five answers come from the
engine `text.*` family; no provider imports `scanEcucValues`, `buildNodeIndex`,
`innermostNodeIdAt` or the retired `src/core/text/arxmlFeatures.ts`.

### 2. Signatures

```ts
openText(uri: string, version: number, text: string): Promise<{ version: number; ecuc: boolean }>;
closeText(uri: string): Promise<void>;
textSymbols(uri: string, version: number): Promise<SymbolData[] | null>;
textToken(uri: string, version: number, offset: number): Promise<{ token: RefToken | null; element: ElementSpan | null }>;
textLinks(uri: string, version: number): Promise<LinkSpan[]>;
textHover(uri: string, version: number, offset: number): Promise<HoverData | null>;
```

### 3. Contracts

- `text.open` is lazy and replaces the cache for `uri`. The host compares
  `document.version` with its local entry and sends the text once per version.
- Ranges and offsets on the wire are **UTF-16 code units**, the same convention as
  `FileIndex.range`; the host converts them with `document.positionAt` and its
  line-start table.
- `textSymbols` returns `null` when the text is not ECUC-Values; only that branch
  falls back to `index.file` definitions. All other text is engine-only.
- `textToken` returns the element span when no reference token contains the offset,
  so references on a module, container, parameter or reference short name still
  answer through `index.referencesFor`.
- `text.close` is sent from `onDidCloseTextDocument`; the local cache entry is
  dropped at the same time.
- A failed request returns `undefined`/`[]` to the provider, clears the local cache
  so the next request reopens after an engine restart, and logs once with the engine
  health state. There is no TypeScript fallback for text features.
- A document above `indexSettings().maxBytes` is never opened in the engine and
  keeps the previous empty/oversized answers.

### 4. Validation & Error Matrix

| Condition | Answer |
|---|---|
| index disabled or URI excluded | `[]` / `undefined` with no engine call |
| text not ECUC-Values | `symbols` uses definitions; links/hover/token stay empty |
| engine returns a stale version | request fails; the local cache is cleared |
| engine process restarted | next provider call reopens the document |
| `text.open` body is not UTF-8 | engine protocol error, host logs once |

### 5. Good/Base/Bad Cases

```ts
// Wrong: scan the buffer in the host and keep a second text implementation.
const model = scanEcucValues(document.getText());

// Correct: one lazy versioned open, then engine answers.
const state = await this.ensure(document); // openText(uri, version, text)
const symbols = await this.engine.textSymbols(uri, state.version);
```

### 6. Tests Required

- `src/test/parity/textParity.test.ts`: symbols and tokens on every fixture, links
  and hover formatting, UTF-16 offsets on BOM/CRLF/entity/multi-byte text.
- `src/test/extension/indexEngineWorkspace.test.ts`: the six command shapes through
  `CoreEngine`.
- `src/test/extension/textFeatures.test.ts`: the five providers, an unsaved buffer
  edit before save, and references on a container short name.

### 7. Wrong vs Correct

```ts
// Wrong: infer freshness from the saved file.
if (document.isDirty) return [];

// Correct: key the engine cache on document.version.
if (entry?.version === document.version) return entry;
```

```ts
// Wrong: assume a non-ECUC document has an engine symbol tree.
return (await engine.textSymbols(uri, version)) ?? [];

// Correct: null means the definitions fallback owns the answer.
return symbols === null ? fileSymbols(document) : symbols.map(toSymbol);
```
