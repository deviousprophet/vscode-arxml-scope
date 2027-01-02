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
  per-chunk JSON arrays. A single workspace file above the host frame limit is
  uploaded through additive `index.load.begin`/`index.load.chunk`/`index.load.end`
  frames mirroring `doc.open.*`.
- Engine requests use three priority lanes: interactive `doc.*`/`text.*`/`diff.*`/
  `copy.*`/`hello`, then demanded `index.*` work, then background `index.*` work.
  Only one frame is in flight; the timeout starts when that frame is written.
  Explicit background build frames wait `IDLE_MS = 750` after the last interactive
  request, while legacy default background lookups are not gated. The host-side
  `EngineWorkspace` queue preserves the same interactive > demand > background order
  and replays indexed files on an engine restart.
- Copy planning lives in Rust (`copy.plan`); `diffPanel` must not import
  `planCopy`/`planDelete`/`wrapWithAncestors` from production code. Those stay as the
  TypeScript reference implementation for the copy tests and benchmark only.

### Visibility, details and streaming contracts

- `documentRows` batches are revision-scoped (`revision`, `seq`, `last`); the page
  installs each contiguous prefix incrementally and resets only on a newer revision.
  The webview coalesces accepted rows through `StreamRowsScheduler` into bounded
  animation-frame slices (at most `STREAM_SLICE_ROWS`), appends only the new synthetic
  lines at the model tail without restoring view state/rebuilding decorations or
  folding, and pauses slices for a short idle window after local editor/details input
  so typing, caret, selection and folds stay stable. Expensive derived refreshes
  (conditions/details/decorations/folding/find) are deferred until idle or completion.
  A row-indexed `documentPatch`/selection flushes queued slices through that row first;
  a newer revision/document discards the old queue. `parseProgress`
  (`revision`, `phase: 'rows' | 'ready'`, `rowsDone`, `rowsTotal?`) drives the
  non-blocking status text, keeps progress visible until the final queued slice is
  applied, and restarts the boot watchdog's ready timer while rows keep arriving.
- Index notifications never repaint rows. The host posts `details`
  (`nodeId`, optional `definition`, optional `definitionCount`) only when the selected
  node's identity changes; the page updates that row's definition metadata in place.
- `documentPatch` carries the engine's additive `reparse: 'local' | 'full'` and
  optional `reparseReason`. Localized structural patches update only the affected
  module/container rows; refused, out-of-node or legacy patches take the full rescan
  path and log one `[boot] <file> reparse: full (<reason>)` line per document.
- Workspace indexing uses per-file stat stamps and 32 MiB load windows (bounded 4 MiB
  batches) with reset once for a fresh build; validation waits for a complete rebuild
  and settles only when the index revision or validation settings change. The open
  file, its directory siblings and engine-reported related targets form a bounded
  demand set (max 200) that is served ahead of background batches.

### Find, freshness and recovery contracts

- Find requests are deadline-bound at the page (`FIND_TIMEOUT_MS = 35_000`): every
  posted request settles once into matches, a definitive zero, an error or one
  timeout notice; the 2 s hint is non-blocking. `postFindError` swallows a disposed
  panel's `postMessage` rejection.
- Page cache entries are revision-stamped (`{ matches, revision }`); a stale answer
  older than the current page revision is dropped and the revealed query is re-asked.
  The host caches `query + options` per document revision (cap 32), never caches
  partial answers while rows stream (`partial: true`), and clears on version change
  or session release. Engine search uses a lazily warmed ASCII haystack for plain
  literal case-insensitive ASCII queries and falls back to the existing matcher for
  regex, whole-word, case-sensitive, non-ASCII or non-ASCII rows.
- Panel/document disposal releases its borrowed engine document id idempotently;
  `openEngineDocument` reacts to an unavailable/failed engine with one restart and
  retry, and Reload/reopen restarts a failed process before reopening. Quarantine is
  attributed to the replayed document on process failure and is cleared after a
  successful restart.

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
