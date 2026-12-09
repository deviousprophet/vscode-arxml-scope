# Editor Session and Protocol Code-Spec

The diff panel has a second state: **merge mode**, off by default. The page posts
`{type:'mergeMode', enabled}` and `{type:'copy', side, key}`, where `side` is the host
side the page mapped from its displayed pane. The host refuses a copy while merge mode is
off, applies exactly one `WorkspaceEdit` to the target document, and shows a Reload/Cancel
modal when the snapshot is older than the document. The read-only diff is the same panel
with merge mode off.

Two independent webview surfaces use the same static-shell + `postMessage` pattern:

- the ECUC custom text editor (`EcucEditorProvider`, `VIEW_TYPE = 'vscode-arxml-scope.ecucEditor'`);
- the semantic diff panel (`DiffPanel.viewType = 'vscode-arxml-scope.diff'`); merge mode is off by default.

The rendering surface is `monaco-editor@0.58.0`, pinned exactly and bundled by esbuild. The
page serializes the existing rows into a synthetic ECUC document (`src/webview/monaco/synthetic.ts`)
and keeps a line -> row -> field-span map; the Monaco model is not a second source of truth.
The editor's Monaco model always has one trailing newline: sticky scroll converts a folding
end to `end + 1`, so without it a scope ending on the last row is considered invalid and the
whole sticky model is dropped. The aligned diff models keep their exact synthetic text because
the diff editor's sticky scroll is disabled. Accepted field edits still become one host `WorkspaceEdit`, written after a short idle pause. Editor-originated edits keep a local journal so Ctrl+Z/Ctrl+Shift+Z preview the previous/next value immediately and queue one host undo/redo; the document remains the document-wide authority, pushes replace the preview, external changes clear the journal, and save/flush waits for the queue to drain. A draft still inside the idle window, and any invalid local draft, is undone locally before it reaches the host; an invalid draft never becomes a host undo. Webview boot is two-phase: a short script timeout and a longer ready timeout, with `bootStarted`/`ready` messages and Reload recovery. The page resets the test API cache before its first post, so `bootStarted` is emitted after `resetVsCodeApi()` and the real webview acquires the VS Code API exactly once. The diff page serializes the aligned
`DiffDocument` rows into two equal-length documents and lets Monaco's diff editor render them.
The webview CSP additionally allows `style-src 'unsafe-inline'`, `worker-src blob:`, `font-src` and
`connect-src` for the fetched worker; no remote code is loaded.

The host owns documents, scans, writes and persistence. A Rust engine process is
required at activation on Windows x64 and Linux x64 (`src/host/engine/engineLoader.ts`,
`npm run engine:build`); macOS and non-x64 targets fail activation before any service
starts. The engine serves the engine-checked scanner, rows, edit plans, diff and copy plans. The editor
validates an edit against the engine model, applies the returned span as one
`WorkspaceEdit`, and replaces the resulting row through a `documentPatch`; the engine is
the single row producer when its session is available, and rows reach the page in
bounded `documentRows` batches (the TypeScript `buildRows` path is the logged
fallback). Each page owns its row store, selection, collapse, search and scroll state;
the editor page also owns its sidebar state. The only cross-runtime channel is the
typed protocol in `src/webviewProtocol.ts` or `src/diffProtocol.ts`.

### Engine supervision and stable handles

`resolveEngine` returns a supervisor-backed `CoreEngine`
(`src/host/engine/engineSupervisor.ts`). Do not add a second engine process or a
TypeScript fallback.

- Host document ids are stable for the whole session. The supervisor maps them to
  the current process id and replays every live document with its last text and row
  options after a restart.
- A process exit or protocol violation rejects in-flight requests, sets the state to
  `restarting`, and spawns a new process with bounded backoff. After five
  consecutive failures the state is `failed` and requests reject with code
  `unavailable`. A protocol/transport failure restarts the engine but does not
  quarantine the active document; only a `fatal` engine error or a process exit does.
- `health()` and `onDidChangeState()` feed the status bar and
  `ARXML Scope: Show Engine Status`; they are optional on `CoreEngine` so test
  doubles stay small.
- New protocol operations must be additive and keep single-frame behavior for small
  documents. Chunked upload is the host-side path above 56 MiB; the engine cap is
  512 MiB.
- Index projections (`index.snapshot`, `index.loadMany`, `index.load`, `index.file`,
  `doc.index`) serialize once and split the **JSON bytes** into frames of at most
  32 MiB; the host joins the bodies before parsing. Never chunk these by item count:
  a large workspace can exceed the 64 MiB host frame cap. `doc.rows` keeps its
  per-chunk JSON arrays.
- Copy planning lives in Rust (`copy.plan`); `diffPanel` must not import
  `planCopy`/`planDelete`/`wrapWithAncestors` from production code. Those stay as the
  TypeScript reference implementation for the copy tests and benchmark only.

### Find and replace

- Find is Monaco's native find widget inside the editor or diff pane, opened with `Ctrl+F`
  (`Ctrl+H` opens the replace row). It is not a toolbar slot; `Escape` closes it and
  returns focus to the editor/list.
- `doc.search` and `diff.search` own the match list, count and navigation. The page patches
  the model's `findMatches`/`findNextMatch`/`findPreviousMatch` to return Rust matches and
  maps each field offset through `searchSpans`; a cache miss requests the query and refreshes
  the open widget when the answer arrives.
- `doc.replace` owns the validated edit plans. The native Replace/Replace All methods are
  intercepted and post a Rust replace request; the page never edits the synthetic text
  locally. Replace is document-only and targets parameter values and container short names.
  All plans are applied in one `WorkspaceEdit`; a refusal writes nothing.
- Search requests are generation-guarded: a late `findResult` for an older request
  id must be ignored after typing, clearing or closing.

## Scenario: Open and coordinate one ECUC custom editor

### 1. Scope / Trigger

- Manifest: `contributes.customEditors` declares `vscode-arxml-scope.ecucEditor` for `*.arxml` with
  `priority: "option"`. A normal open still uses the text editor; activation is explicit.
- Triggers:
  - `vscode-arxml-scope.openEcucEditor` (`Open with ECUC Editor`) and the Explorer/editor context
    submenu `arxmlScope.actions`;
  - VS Code's **Open With…**;
  - `vscode-arxml-scope.revealInEcucEditor` / `EcucEditorProvider.selectNode(uri, nodeId)`;
  - `vscode-arxml-scope.revealInSource` in the opposite direction.
- The provider is registered in `src/extension.ts` as the custom editor for `VIEW_TYPE`; the command
  handlers live in `src/commands.ts`.

### 2. Signatures

```typescript
// src/host/ecucEditorProvider.ts
export const VIEW_TYPE = 'vscode-arxml-scope.ecucEditor';
export function gateReason(text: string, filePath: string): string | undefined;
export class EcucEditorProvider implements vscode.CustomTextEditorProvider {
  resolveCustomTextEditor(
    document: vscode.TextDocument,
    panel: vscode.WebviewPanel,
    _token: vscode.CancellationToken
  ): void;
  selectNode(uri: vscode.Uri, nodeId: string): Promise<void>;
}

// src/core/ecuc
export function scanEcucValues(text: string): EcucDocumentModel;
export function buildRows(model: EcucDocumentModel, options?: RowBuildOptions): RowDocument;
export function buildNodeIndex(model: EcucDocumentModel): NodeIndex;

// src/host/webviewShell.ts
export function editorShell(assets: WebviewShellAssets): string;

// src/webviewProtocol.ts
export type EditorProviderToWebview =
  | { type: 'document'; document: EditorDocumentPayload } // selectedId, header, settings, revision, dirty
  | { type: 'documentRows'; revision: number; seq: number; last: boolean; rows: EcucRow[] }
  | { type: 'documentPatch'; patch: EditorRowPatch; header?: EditorDocumentHeader; selectedId?: string; revision?: number; dirty?: boolean }
  | { type: 'editResult'; editId: number; ok: boolean; reason?: string; revision: number }
  | { type: 'dirty'; dirty: boolean; revision: number }
  | { type: 'flushEdits'; requestId: number }
  | { type: 'conditions'; entries: ConditionEntry[] }
  | { type: 'select'; nodeId: string }
  | { type: 'notice'; message: string; kind?: 'warn' | 'info'; inline?: boolean; scope?: 'details' | 'conditions' }
  | { type: 'error'; message: string };
export type EditorWebviewToProvider =
  | { type: 'ready' }
  | { type: 'select'; nodeId: string }
  | { type: 'reveal'; nodeId: string }
  | { type: 'follow'; nodeId: string }
  | { type: 'edit'; editId?: number; nodeId: string; field?: 'value' | 'shortName' | 'definitionRef'; value: string; baseRevision?: number }
  | { type: 'flushed'; requestId: number }
  | { type: 'delete'; nodeId: string }
  | { type: 'duplicate'; nodeId: string }
  | { type: 'conditions'; entries: ConditionEntry[] };
export function editorMessageType(message: unknown): string | undefined;
export function documentHeader(model: EcucDocumentModel): EditorDocumentHeader;

// src/host/ecucEdit.ts and ecucStructureEdit.ts
export function buildEdit(model: EcucDocumentModel, text: string, nodeId: string, value: string): EditPlan;
export function buildFieldEdit(
  model: EcucDocumentModel,
  text: string,
  nodeId: string,
  field: 'shortName' | 'definitionRef',
  value: string
): EditPlan;
export async function applyEdit(document: vscode.TextDocument, record: EcucEditRecord): Promise<ApplyResult>;
export function planDelete(model: EcucDocumentModel, text: string, nodeId: string): StructurePlan;
export function planDuplicate(
  model: EcucDocumentModel,
  text: string,
  nodeId: string,
  duplicateName?: string
): StructurePlan;
export async function applyStructureEdit(
  document: vscode.TextDocument,
  record: StructureEditRecord
): Promise<ApplyResult>;

// src/host/bootWatchdog.ts
export function watchBoot(onSilent: () => void, timeoutMs: number): BootWatchdog;
```

The page boot order is `mountEditor()` from `src/webview/editorMonaco.ts`: install the console error
reporter, subscribe to `message`, wire the sidebar, Conditions panel, Details editor, toolbar and
search components, mount one `DocumentTreeView('#tree', 'document', …)`, initialize an empty row
store, then `postToHost({ type: 'ready' })`.

### 3. Contracts

1. **Gate before shell.** `resolveCustomTextEditor` calls `gateReason(document.getText(), uri.fsPath)`.
   A refusal shows one warning and executes `vscode.openWith` with `'default'`; `webview.html` is never
   set, so no empty page flashes. A successful gate then sets `webview.options`
   (`enableScripts: true`, `localResourceRoots: [extensionUri]`) and `webview.html = editorShell(...)`.
2. **Scan per document change, then build rows.** `resolveCustomTextEditor` scans the open document
   once into `model`; `onDidChangeTextDocument` re-scans it into the same `model`. Every push reads
   `arxmlScope.ecuc.editor.sort` / `sortExcept`, adds the normalized condition map, and calls
   `buildRows(model, options)`. The result is posted as one `document` envelope:
   `{ type: 'document', document: { rows, selectedId, header: documentHeader(model) } }`.
   There is no HTML/tree markup in the payload.
3. **One refresh path.** A change to this document re-scans `model` and pushes. An
   `onDidChangeConfiguration` for `arxmlScope.ecuc.editor` and the `conditions` message rebuild rows
   from the current `model` and push. A successful write does not push separately: it relies on the
   document-change event.
4. **Boot handshake.** The host arms `watchBoot` for 10 s. The page posts `{ type: 'ready' }`; the host
   answers with the current `conditions` entries and then the `document` payload. A reload therefore
   cannot show an empty tree or stale condition values.
5. **Message dispatch.** `panel.webview.onDidReceiveMessage((raw: unknown))` first checks
   `editorMessageType(raw)`; anything without a string `type` is ignored. `ready`, `conditions`,
   `undo`/`redo`, `flushed`/`save` are handled first; the remaining messages must carry a string
   `nodeId`. `edit` also requires a string `value`; a missing `field` normalizes to `'value'`, and
   an unknown field is answered with a refusal result. `select` only updates the host's selection
   map.
6. **One user action, one write.** `editField` validates against the current text (or the engine's
   retained model), then applies exactly one `WorkspaceEdit` through `applyEdit`. Edits carry
   `editId` and `baseRevision`; the host serializes them on `session.editChain` and answers each with
   `{ type: 'editResult', editId, ok, reason?, revision, nextNodeId? }`; `nextNodeId` is present only
   when the write renumbers the node (a container rename). Every `document` / `documentPatch` push
   carries `revision` and `dirty`, a save posts `dirty`, and the native `TextDocument` dirty dot is
   the only unsaved-changes indicator: the panel title stays the file name and the toolbar status
   slot is reserved for blocked/stale rows.
   `onWillSaveTextDocument` asks the page to flush pending edits (`flushEdits`/`flushed`) and waits
   for the queue before the save. Typing, backspace, Delete, word-delete, cut/paste and a
   selection replace queue the shared draft, and a short idle pause (120 ms) writes every valid
   draft through the same `editField` path, so the document is dirty as soon as the edit lands.
   Invalid values stay in the page and never write. The page-level `Ctrl+S` handler is the save
   barrier: it flushes the idle window immediately, blocks on local invalid fields, waits for
   every `editResult`, and posts `save`; the host drains `editChain` and calls `document.save()`.
   Editor blur and page hide also flush the idle window. A draft whose row is no longer in the
   row store stays queued but stops the save: a persistent banner says the row is gone, the dead
   node's Details is disabled, and Discard draft/Reload recover it; neither `edit` nor `save` is
   posted.
   The editor is read-only unless every selection is single-line and wholly inside one editable
   `FieldSpan`; blocked input shows the page's read-only message and an editable-span hover hint,
   and never moves the caret into a neighbouring field. A rejected change restores the caret to
   the change's start position as a fallback.
   Delete and duplicate go through `planDelete` / `planDuplicate` and `applyStructureEdit` after a
   modal confirmation. A refusal posts a `notice` (for a field, `inline: true`, `scope: 'details'`),
   keeps the visible text marked invalid and leaves the bytes untouched.
7. **One shared Details/editor draft.** Details input events call `previewEdit`, not `commitEdit`;
   the page routes both views through `applyLocalField`. `Enter` does not commit, `Tab` leaves
   focus to the browser, `Escape` restores the field's accepted value. The shared draft survives a
   selection change, so edits on several rows write through independently; any invalid row blocks
   the save. Each inspector rebuild seeds its
   controls from the shared draft and restores the focused control's caret; an inspector rebuild
   must not drop focus. Local syntax markers and the `#editor-error-strip` live in the page;
   invalid values never enter the `TextDocument` and block save until corrected or reverted.
8. **Renames follow the id.** A container rename changes its path-based id. Before writing,
   `editField` stores `plan.nextNodeId` for the host selection, and the `editResult` carries the same
   id as its optional `nextNodeId` field; the re-scan that follows the document change carries that
   surviving id. A refused write restores the previous selection entry. The page records every
   posted short-name write as a durable rename intent. The host may answer `editResult` before its
   re-scan, so the next `document`/`documentPatch` resolves the intent from that host pair — never
   by deriving an id from the short name or its ordinal. It then re-keys pending, invalid and
   in-flight drafts plus the Details caret from the old id to the new id, and defers a second
   `Ctrl+S` until that happens. Nested intents resolve deepest-first from the same pairs. A refusal
   clears the intent; an intent whose old row is gone without the host's row leaves its drafts
   stale, blocks the save and never addresses the dead id.
9. **Reveal and follow are navigation only.** `reveal` maps the node id through
   `buildNodeIndex(model).byId` and calls `revealRangeInTextEditor` with the panel's column;
   `arxmlScope.ecuc.editor.revealMode` (`beside`, `focus`, `replace`) decides where the source opens.
   `follow` resolves a same-file reference through `followReference`; the resolved range is mapped back
   to a node id and posted as `select`. Failure is a Details notice, never a write.
10. **Dispose everything.** The panel's `onDidDispose` disposes the boot watchdog and every subscription
    and deletes the document's panel, selection and pending entries (`forget`).
11. **Layout survives a re-scan.** The toolbar, sidebar, tabs, inspector and Conditions panel are
    outside the row window. The row store, flattened display list, virtual range and selected subtree
    are rebuilt in place; the shell and panels are not replaced.

### 4. Validation & Error Matrix

| Condition | Behaviour |
|---|---|
| Path is not `.arxml` | `gateReason` refuses; one warning; file reopens in the text editor; no webview HTML is written. |
| File has no `ECUC-MODULE-CONFIGURATION-VALUES` | Same refusal path as above. |
| Page does not post `ready` within 10 s | `watchBoot` shows one warning naming the file and the Webview Developer Tools; the panel is left open. |
| Message without a string `type` | Ignored (`editorMessageType` returns `undefined`). |
| `conditions.entries` is not an array | Ignored; it is not treated as “clear all”. |
| Condition entries contain invalid names | Normalized entries are kept/saved; invalid names are dropped and one `notice` with `kind: 'warn'`, `scope: 'conditions'` lists up to five. |
| `edit` without a string `value` | Ignored. |
| `edit.field` is absent | Normalized to `'value'`. |
| `edit.field` is not `value` / `shortName` / `definitionRef` | Ignored. |
| Node id no longer exists | `notice` (warn, details); no write. |
| Region moved, disappeared, or is CDATA | `applyEdit` refuses with a reason; for a field edit the notice is inline and the prior selection is restored. |
| Container field edit targets a non-container / module | `buildFieldEdit` refuses; no write. |
| Delete/duplicate plan is stale | Refusal notice in Details; no partial write. |
| Modal confirmation is cancelled | No plan is applied and no message is posted. |
| `follow` target is unresolved or not an ECUC row | `notice` (warn, details); no selection change. |
| `reveal` node id is unknown | No-op; no editor is opened. |

### 5. Good/Base/Bad Cases

- **Good:** an integer `<VALUE>` edit goes from details input → `{ type: 'edit', nodeId, value }` →
  `buildEdit` → one `WorkspaceEdit` → `onDidChangeTextDocument` re-scan → `document` push with the same
  selected id. The on-disk bytes differ only inside `<VALUE>`.
- **Base:** the panel opens on a valid file with no selection. `buildRows` emits the module and its
  containers; the page posts `ready`, receives `conditions` then `document`, and paints the viewport
  window with the Details tab showing the empty state.
- **Good:** a container rename predicts the new id before `applyEdit`, so the renamed container stays
  selected after the re-scan.
- **Bad:** building a full-tree HTML string in the provider and assigning it to `webview.html` on every
  change. It bypasses the protocol, loses selection/collapse/search state, and defeats the virtual
  window.
- **Bad:** writing a stored offset after a previous edit changed the value length. `applyEdit` must
  recompute the region by re-scanning; a stale region is a refusal, not a shifted write.

### 6. Tests Required

- `src/test/extension/activation.test.ts` — opt-in activation and the gate/refusal path.
- `src/test/extension/bootWatchdog.test.ts` — silent page, settle, dispose.
- `src/test/extension/editing.test.ts` — plan/apply, one edit, refusal, bytes on disk, undo.
- `src/test/extension/rescan.test.ts` — one refresh path, selection survival, settings change.
- `src/test/extension/reveal.test.ts`, `references.test.ts` — source↔editor mapping and same-file follow.
- `src/test/extension/structureEdit.test.ts` — delete/duplicate plans, stale bytes, one edit.
- `src/test/extension/uxConditions.test.ts`, `conditionValues.test.ts` — normalization, invalid names,
  persistence and row re-push.
- Page suites: `src/test/webview/bootOrder.test.ts`, `editorDisabled.test.ts`,
  `findBridge.test.ts` — boot order, the disabled path and the Monaco find bridge; component suites
  under `src/test/webview/components/` for the mounted controls.
- The write criterion is bytes, not a model field: compare the whole file and confirm one contiguous
  span moved. Real focus/hover/scroll behaviour still needs the Extension Development Host.

### 7. Wrong vs Correct

```ts
// Wrong: set the shell before the gate. A refused file flashes an empty document tree.
panel.webview.html = this.html(panel.webview);
const reason = gateReason(document.getText(), document.uri.fsPath);
if (reason) { void vscode.window.showWarningMessage(reason); return; }

// Correct: the gate runs first; a refusal opens the text editor and never writes webview.html.
const reason = gateReason(document.getText(), document.uri.fsPath);
if (reason) {
  void vscode.window.showWarningMessage(reason);
  void vscode.commands.executeCommand('vscode.openWith', document.uri, 'default');
  panel.onDidDispose(() => this.forget(key));
  return;
}
panel.webview.html = this.html(panel.webview);
```

```ts
// Wrong: send markup, or use a stale message name.
void panel.webview.postMessage({ type: 'model', html: renderTree(model) });

// Correct: send the row document under the protocol's `document` envelope.
void panel.webview.postMessage({
  type: 'document',
  document: { rows: rows.rows, selectedId, header: documentHeader(model) },
});
```

```ts
// Wrong: post `select` after a rename without predicting the new id; the re-scan loses the row.
await applyEdit(document, plan.record);
await panel.webview.postMessage({ type: 'select', nodeId });

// Correct: store the predicted id before the write; a refusal restores the previous entry.
this.selections.set(key, plan.nextNodeId!);
const applied = await applyEdit(document, plan.record);
if (!applied.ok) { this.selections.set(key, previous!); /* post inline notice */ }
```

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
6. **An edit is a full re-scan after 150 ms; a mode toggle is not.** A change to either URI schedules
   one `refreshNow`; a generation token makes an older async refresh stale. A successful read rebuilds
   both sides and posts a new `document`. A `matchMode` request reuses the prepared rows/ranges and the
   `DiffSession` document cache; if either `TextDocument.version` changed it falls back to
   `refreshNow` instead of showing stale rows. If a side stops being ECUC, the last good document stays
   visible and `error` explains why it stopped updating.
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
13. **A copy is patched, then acknowledged, then tracked.** `applyPlan` applies one `WorkspaceEdit` and
    updates the prepared side's version; `patchAfterCopy` sends the same span to `doc.update` +
    `diff.patch` and posts `documentPatch`. The page applies the patch as a line-level model edit and
    restores both view states, so scroll, folds, selection and the sash survive. A refused patch falls
    back to the debounced rebuild, and the copy is still acknowledged: the write did happen.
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
| Panel is disposed during a refresh | Generation check returns; nothing is posted. |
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
- `ux-review` Preview mode — `diff-copied` and `editor-copied` prove the margin marker paints on the copied
  side only and stays distinct from diff paint.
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
