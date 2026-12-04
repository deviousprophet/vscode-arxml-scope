# ECUC Editor

The ECUC editor is a custom editor for AUTOSAR ECUC-Values `.arxml` files. It shows modules,
containers, parameters and references as a keyboard-navigable Document instead of raw XML, and writes
only the text of the field the user edited.

The editor is opt-in: a normal open still uses VS Code's text editor.

## Opening a file

Use any of:

- In the Explorer, right-click an `.arxml` file and choose **ARXML Scope → Open with ECUC Editor**.
- With an `.arxml` file active, right-click the editor and use the same **ARXML Scope** submenu.
- Run **ARXML Scope: Open with ECUC Editor** from the Command Palette.
- Use **Open With…** and pick **ECUC Values Editor**.

The file must have an `.arxml` extension and contain an `ECUC-MODULE-CONFIGURATION-VALUES` element.
Otherwise the extension explains why and hands the file back to the text editor. The custom editor's
manifest priority is `option`, so it never claims an `.arxml` file by default.

A large file opens with a warning instead of a refusal. Above
`arxmlScope.ecuc.largeFileLimitMB` (20 MiB by default) the editor names the size and asks
**Open Anyway** or **Open in Text Editor**; a second hard warning at 50 MiB says the editor may
become unresponsive. Both tiers only warn: **Open Anyway**
always opens the normal editor, and a dismissed modal leaves a page with the same two actions. Nothing
switches to the text editor on its own, and the warning is evaluated once per open, not on every edit
or refresh. Indexing and validation keep their own limits and are never disabled by this warning.

The page can be reloaded (for example after a webview crash) and asks the host for the current rows and
condition values again. It does not rely on the first HTML payload carrying model data.

Startup is staged. A short script timeout catches a page whose script never ran and offers **Reload
Editor** plus the webview developer-tools hint. Once the script reports in, a longer ready timeout
covers Monaco mounting and offers **Reload Editor** instead of the failure message. Boot timings are
written to the **ARXML Scope Editor** output channel, and a stalled Monaco worker asset falls back to a
no-op worker so it cannot block the editor.

## The Document surface

The left side is a single **Document** view; there is no Tree/Document toggle. The Document is a Monaco
editor over a synthetic text: one display line per row, with the row's fields mapped back to the ECUC
model. Selection, scrolling, folding, word wrap, minimap and sticky scroll are the host editor's; undo history belongs to the document.

- Modules, containers, parameters and references are emitted in display order.
- A module label is the dotted definition path; a container shows its definition tail and short name;
  a parameter shows its name, `=`, value and quiet meta; a reference shows its name and target.
- Schema and package information is the first content in the document. These lines scroll with the
  rows, use the same row shell and are searchable and focusable, but they are not ECUC nodes: clicking
  one never changes the selection or Details. One blank line separates the header from the first
  module. The editor has no file-name strip.
- One blank numbered line separates consecutive module groups. It sits above the module's annotations,
  has no rule, border, hover or selection treatment, and clicking it or its number changes nothing. The
  first module has no module gap.
- Line numbers are Monaco's model-line numbers, starting at 1. Folding hides lines but does not
  renumber the visible ones; the numbers follow the rows vertically and stay fixed during horizontal
  scrolling. Clicking a number selects that display line, and the row selection follows the cursor.
- Annotations appear as muted italic comment lines directly above their node. Selecting a container
  tints the annotation rows of its descendants; the annotation rows stay non-selectable and clicking
  one changes nothing.
- Containers draw `{` and `}` brace rows. An empty container shows `{ }`.
- A container folds from the fold control beside its first line or with the toolbar. **Collapse**
  folds every container; **Expand** unfolds them again.
- Selecting a container tints its visible subtree; syntax tokens keep their colours.
- Long labels, values and metadata stay on one line and scroll horizontally.
- Row text is selectable: drag or double-click to select labels, values, meta and comments, then use
  the native webview copy shortcut. A selection spanning two or more rows copies one line per display
  row, including the Document's indentation. The fold control and sidebar chrome stay non-selectable,
  and a double-click never opens the source editor.

Only the visible window is rendered; Monaco owns vertical and horizontal scrolling, the minimap and
sticky scope headers.

### Keyboard

| Key | Action |
|---|---|
| `Up` / `Down`, `Home` / `End`, `PageUp` / `PageDown` | Move the cursor and the row selection through the document. |
| `Left` / `Right` | Move the cursor within the row; use the fold control or the toolbar to collapse or expand. |
| `F2` | Open the selected parameter's Details value editor. |
| `Ctrl+Enter` / `Alt+Enter` | Reveal the selected row in source. |
| `Alt+Z` | Toggle word wrap. |
| `Ctrl+S` | Save to disk; also flushes an edit still in the short idle window. |
| `Ctrl+F` / `Ctrl+H` | Find, or find and replace. |
| `Ctrl+Z` / `Ctrl+Shift+Z` / `Ctrl+Y` | Undo/redo; each accepted edit is one step in the editor's document history. |

### Search and replace

`Ctrl+F` / `Cmd+F` opens Monaco's native find widget inside the editor; `Ctrl+H` opens it with
the replace row. `Escape` closes it and returns focus to the Document.

- The three toggles are `Aa` case sensitive, `ab|` match whole word and `.*` regular expression.
- The Rust engine owns the match list, the count, navigation and replace plans. Typing starts a
  new request; `Enter` jumps to the next match, `Shift+Enter` goes back, and `F3` / `Shift+F3`
  cycle. The native count reads `1 of N` or `No results`; an invalid pattern is reported in
  Details.
- Every reported match is mapped from its field offsets onto the synthetic line, so only real
  ARXML matches are marked. Monaco's theme-aware find colours mark all hits and the current one.
- Replace edits parameter values and container short names only. `Replace` changes the current
  occurrence; `Replace All` plans every replaceable field atomically. Module labels, reference
  targets, meta text and headers refuse with an inline notice. Preserve case (`AB↔`) copies the
  matched text's case style.
- A match in numeric formatting that differs from the raw value is search-only; the engine will
  not guess a replacement span.
- Search jumps and marks; it never hides rows. A jump expands the target's ancestors and selects
  the target but keeps focus in the find input.

## Details panel

Select a row to populate the **Details** tab on the right. The panel reads the selected row from the row
store, so a selection that is scrolled out of the rendered window still shows correct data.

It shows the node kind, label, definition reference, short name, variant, AUTOSAR type, value or
reference target, contexts, conditions and annotations as applicable.

- Integer values show Decimal, Hexadecimal and Binary formats; Float shows Decimal only.
- When the workspace index resolves the row's `DEFINITION-REF`, Details adds **Definition type**,
  **Range**, **Default**, **Multiplicity**, **Values** (enumeration literals), **Destination**,
  **Definition description** and **Definition file**. Only declared fields appear.
- References show **Jump to target** only when the target resolves to a row in the same file.
- **Reveal in source** opens the text editor at the node's range.
- The Details status line carries follow failures. A field refusal appears inline beside the control
  while Details is visible and in the top strip when it is hidden; the status line never repeats it.
  There is no field-error banner, Source block or copy action; the stale-draft banner is the only
  page-level recovery notice.

## Workspace index and definitions

The extension's engine keeps an index of every `.arxml` file in the workspace. It is built on
activation, follows file creation, saves and deletion, and is thrown away when the window closes.
Nothing is written beside your files, and the extension host keeps no second index.

- The status bar shows **ARXML Scope: N files indexed** and the cross-file check mode. Hover it for
  element, reference, definition and package counts; click it to cycle `auto` / `always` / `never`, or
  run **ARXML Scope: Rebuild Workspace Index** to rebuild.
- **Details** resolves a container or parameter `DEFINITION-REF` against `ECUC-MODULE-DEF` and
  `ECUC-PARAM-CONF-CONTAINER-DEF` elements in any indexed file. A unique suffix resolves; copies of one
  identity resolve to the copy in the referencing file, or to every copy for navigation. A definition
  path shared by several bodies shows `N definitions found` instead of silently picking one.
- `arxmlScope.index.enabled` turns the index off; `arxmlScope.index.maxFileSizeMB` (default 50) skips
  files that are too large to read comfortably, and `arxmlScope.index.exclude` drops generated or
  duplicate trees before discovery. Skipped and excluded files are reported in the status bar tooltip.
  A file explicitly opened in the ECUC editor is indexed regardless of `maxFileSizeMB`; closing it
  returns the file to the background skip rule.
- Indexed files may be UTF-8 (with or without a BOM), UTF-16LE/BE with a BOM, or declare UTF-8,
  ISO-8859-1, windows-1252 or US-ASCII. An unsupported encoding is skipped and reported instead of
  being decoded as incorrect text.
- A save updates only that file's index contribution. A full rebuild still replaces the whole index.

## Validation

Validation runs after each index change and publishes to the Problems panel and the text editor. It is
debounced, runs in short slices so the editor stays responsive, and the status bar shows
**ARXML Scope: validating…** while a pass is active. A newer index change cancels the running pass and
starts a fresh one.

- Broken references are reported only for `DEST`s the index models with a path
  (`ECUC-MODULE-CONFIGURATION-VALUES`, `ECUC-CONTAINER-VALUE`); parameter-value and non-ECUC `DEST`s
  are not judged.
- Identical cross-file copies are silent. Copies are compared only when their effective conditions
  match (own `SW-SYSCOND` plus every ancestor's); different conditions are alternatives. A same-path
  copy with different content under the same condition is a `duplicateShortName` warning with related
  locations; the rule's configured severity applies.
- Multiplicity counts occurrences under one parent instance. The same definition under different
  parents is not a violation, and a duplicate index declaration of one instance counts once.
- `ECUC-ADD-INFO-PARAM-DEF` children and required children with a `DEFAULT-VALUE` are not missing.
- An empty `<VALUE>` means “use the default”; Boolean `0`/`1` and float `INF`/`-INF`/`NaN` are valid.
- Missing definitions are grouped at the highest missing ancestor (or the missing module definition)
  with an instance count.
- `arxmlScope.validation.maxDiagnosticsPerFile` (500) and `maxDiagnostics` (5000) cap the panel; one
  summary diagnostic per file states how many problems were hidden. `0` disables a cap.

## Plain text editor

The same index backs the normal text editor, without opening the custom editor:

- **Outline / breadcrumbs** list modules, containers, parameters and references; definition files
  list their module, container, parameter and reference definitions.
- **Go to Definition** on a `DEFINITION-REF` opens the definition; on a `VALUE-REF` / `TARGET-REF` it
  opens the target element, across files.
- **Find References** on a container/module short name or a definition lists every instance and
  reference that resolves to it.
- **Document links** make every resolving `*-REF` path clickable.
- **Hover** shows the target path and kind, or the definition type, range, multiplicity and
  description.
- Diagnostics from the validation rules appear in the Problems panel and as text-editor markers.
- Outline, links and hover read the workspace index. A file above `arxmlScope.index.maxFileSizeMB`
  still opens normally, and opening it in the ECUC editor adds its buffer to the index.

The text editor uses the document's current text, so unsaved edits participate. The custom editor's
**Find references** button lists the same reverse references in a Quick Pick.

The reverse-reference map is updated per file when a save only changes values or references. A
structural change (a module/container added, removed or renamed, or a changed `DEFINITION-REF`)
invalidates it, and the next **Find References** rebuilds it lazily.

The right edge also has a **Conditions** tab. Both tabs share the panel; only one is visible at a time.
The toolbar's **Sidebar** toggle hides the whole shell and gives the Document the full width; showing
it restores the previous tab (Details by default). It is a quiet chrome toggle: its pressed state is a
subtle tint, not the primary option fill the Semantic/Strict group uses. The sidebar width, active tab, section sizes,
collapsed sections and visibility persist across a webview reload.

## Editing rules

The Document surface supports direct value and container-short-name typing; definition-ref and
structural edits stay in Details or the row context menu. Details is another view of the same
in-memory draft: typing there updates the Monaco value and vice versa. The editor is optimistic:
the typed text appears immediately and a valid edit is applied to the editor's custom-document
buffer after a short idle pause, so the tab's normal dirty dot is the only unsaved-changes
indicator. Edits carry an id and document revision; the host serializes its buffer edits and
acknowledges each one. A refused or locally invalid value stays visible with a red marker,
never applies to the buffer, and blocks saving. `Ctrl+S` flushes any edit still in the idle
window, waits for validation, and writes the buffer to disk.

The editor watches the file on disk while the panel is open (files opened from a workspace folder).
A change while the buffer is clean is adopted and re-rendered; a change while it is dirty asks before
discarding the draft, with **Reload from Disk** or **Keep My Changes**. Reloading re-reads the bytes
and clears the undo history.

Only values and short names accept typing. Elsewhere the editor is read-only: a blocked keystroke
shows `Read-only text — edit only values and short names` and leaves the cursor where it was.
Hovering an editable value on the selected row reveals it before you type.

### Copied rows

A merge copy in the [diff](MERGE.md) writes into this document too. Until you save, the rows that
copy created or changed carry a modified-line marker in the margin (and a faint line tint), which
is distinct from typing a value yourself. The marker follows the copy, not the cursor: editing over a
copied row, or undoing the copy, removes it, while other unsaved rows keep theirs. `Ctrl+S` clears
every copied-row marker after the host acknowledges the save. The source side of the comparison is
never marked.

### Field edits

- A parameter's `<VALUE>` is edited with a text input, a `true`/`false` select for a Boolean
  parameter, or a literal select when the indexed definition is an enumeration. The enum select
  starts with an empty `—` option, lists the definition literals, and keeps an unknown current value
  as `<value> (not in definition)`. Without an indexed definition or literals it stays a text input.
- A container's `<SHORT-NAME>` and `<DEFINITION-REF>` have text inputs in Details; the short name is
  also typed directly in the Document.
- Details typing is live; `Enter` does not commit. `Escape` restores the field's accepted value, and
  `Tab` uses normal browser focus movement without writing.
- Integer, Float, Boolean and XML-invalid input is marked locally as a problem while typing; the host
  still validates the complete value against Rust before it reaches the document. Numeric formats
  follow the draft; while the draft cannot be formatted they read `last accepted value` instead of
  showing the previous numbers.
- A refusal keeps the typed text, marks the field inline, and blocks save; the toolbar carries one
  compact `Invalid value`/`Short name refused`/`Save blocked` state. The same reason is not repeated
  in the page strip or the status line while the field is visible. The refused value never reaches
  the file.
- If an external change removes the draft's row, the draft is kept but marked blocked: a persistent
  banner says **This row is no longer in the file**, that row's Details controls are disabled, and
  **Discard draft** removes the local text while **Reload** re-scans the document. `Ctrl+S` stays
  blocked and does not resend the dead draft.
- A value backed by CDATA is shown but not editable.
- A module cannot be renamed: its short name is part of every container id.
- Direct typing is local-first: the value stays visible while the host write is in flight, and a
  host re-scan cannot overwrite a newer local field.

Each accepted edit is exactly one change in the custom document's buffer, so it is one undo step
in the editor's history.
Undo and redo update the visible value immediately while the engine rows catch up; one `Ctrl+Z`
still equals one buffer change. Saving waits for any queued undo/redo to reach the buffer first.
Invalid local text is undone and redone locally before it ever reaches the buffer.

The editor validates the value against the Rust engine's retained model, which also returns the exact
span to replace, so the host does not re-scan to find or to apply the region. After the write the engine
answers the document change with a one-row patch: the page replaces that row in place and the source
keeps the new bytes. A structural change (a rename, delete or duplicate) still re-scans and re-pushes
the row store, because it moves rows rather than one value.

The engine's copy of the text is a cache of the custom document's buffer: every change it applies
comes from the host's accepted buffer edits, and if the buffer moves while the engine is opening it, the panel stays on
the TypeScript path for that session instead of risking a desynchronised edit.

### Structural edits

Right-click a **container** or **parameter** row for **Duplicate** and **Delete**. Other row kinds keep
the native context menu.

- **Delete** asks for confirmation and removes the whole element, including descendants.
- **Duplicate** inserts a copy after the original. A container copy asks for a unique short name first;
  a parameter copy keeps its `DEFINITION-REF` and value.
- Both actions re-scan and compare the recorded element bytes before writing, so a moved node is a
  refusal instead of a partial edit.
- One `Ctrl+Z` restores either action.

The editor does not create a brand-new container or parameter from scratch.

## Conditions panel

The **Conditions** tab edits the workspace values used to evaluate each node's own `SW-SYSCOND`.

- Values are stored per workspace in `workspaceState` under `arxmlScope.conditionValues.v1`; they are
  never written beside the ARXML.
- The panel lists constants referenced by the current document as document-owned rows: their values can
  be edited, but the rows cannot be removed. A manual row (a name the document does not reference) can
  be added, edited and removed.
- **Add** creates an unsaved draft; only **Save** commits and posts the entries. **Cancel** restores the
  committed value. **Clear values** empties the committed values but keeps the rows.
- The panel refuses an invalid name before it is saved. If a message still carries one, the host drops
  it, keeps the valid entries and reports the dropped names in the Conditions status.
- An empty committed value counts as **not set** and leaves the condition `unknown`.
- A false condition dims its row. On a container or module it disables the whole subtree; on a
  parameter or reference it disables only that row. An `unknown` condition never disables a row.
- Hover a condition chip to see one `NAME = value` line per referenced constant. `(not set)` means no
  value has been entered; strings are quoted.

## Reveal and navigation

| Action | Behaviour |
|---|---|
| **Reveal in source** (Details, `Ctrl+Enter`/`Alt+Enter` on a row) | Opens the ARXML text editor at the node's range. |
| **Jump to target** (Details, reference only) | Follows a reference across files; a same-file target selects the row, an ECUC-Values target opens that file at its row, and any other ARXML target opens the text editor at its range. |
| **Find references** (Details, module/container) | Lists every indexed reference that resolves to the selected element; choosing one reveals it in the text editor. |
| **ARXML Scope: Reveal in ARXML Source** | Command Palette entry for the same reveal path. |
| **ARXML Scope: Reveal in ECUC Editor** | From the active text editor, maps the cursor offset to the innermost ECUC node and opens/selects it in the ECUC editor. |

Reveal in source uses the panel's own column, so the source opens beside the ECUC editor rather than
beside whatever tab happens to be active. The `arxmlScope.ecuc.editor.revealMode` setting controls what
happens next.

Reference resolution for **Jump to target** uses the workspace index: an absent or ambiguous target is
reported instead of guessed. A target in a non-ECUC ARXML file opens the text editor. Definition
lookup is also cross-file and updates an open panel when a definition file changes.

## Settings

| Setting | Values | Default | Effect |
|---|---|---|---|
| `arxmlScope.ecuc.editor.sort` | `all` / `declaration` | `all` | `all` sorts modules, containers, parameters and references by the display rules; `declaration` keeps the file's own order. |
| `arxmlScope.ecuc.editor.sortExcept` | array of `DEFINITION-REF` tails | the 15-entry legacy list | Rows whose definition tail matches keep declaration order even under `sort: all`. |
| `arxmlScope.ecuc.largeFileLimitMB` | number 1–50 | `20` | Warn before opening one ECUC Values file above this many MiB. The warning offers **Open Anyway** and **Open in Text Editor** and never blocks the editor. A 50 MiB hard warning is the second tier; 50 is also the VS Code extension-host text-document ceiling. Indexing and validation keep their own settings. |
| `arxmlScope.ecuc.editor.revealMode` | `beside` / `focus` / `replace` | `beside` | `beside` opens the source next to the editor and keeps focus in the editor; `focus` also moves focus to the source; `replace` closes the ECUC editor's tab after showing the text editor, so one tab remains. |
| `arxmlScope.index.enabled` | boolean | `true` | Build the engine's workspace index used for definition details and the status bar. |
| `arxmlScope.index.maxFileSizeMB` | number ≥ 1 | `50` | Largest `.arxml` file background discovery reads. A file explicitly opened in the ECUC editor is indexed regardless. Larger skipped files are reported; the tooltip names the reason and the threshold (`over arxmlScope.index.maxFileSizeMB = 1 MB`). Unreadable files and files with an unsupported encoding are reported with their own reason. |
| `arxmlScope.index.exclude` | array of workspace-relative globs | `[]` | Files never indexed, validated or used by navigation or text-editor features. Example: `**/_fwd/**`, `**/_out/**`, `**/_gen/**`. |
| `arxmlScope.validation.enabled` | boolean | `true` | Publish ECUC validation diagnostics to the Problems panel and the text editor. |
| `arxmlScope.validation.severities` | per-rule `error` / `warning` / `information` / `off` | see defaults | Choose the severity of each rule, or turn one off. |
| `arxmlScope.validation.maxDiagnosticsPerFile` | number ≥ 0 | `500` | Maximum diagnostics per file; `0` is unlimited. A summary reports hidden problems. |
| `arxmlScope.validation.maxDiagnostics` | number ≥ 0 | `5000` | Maximum diagnostics for the workspace; `0` is unlimited. |
| `arxmlScope.validation.crossFileRules` | `auto` / `always` / `never` | `auto` | `auto` runs cross-file checks only when the index contains an ECUC definition; `always` reproduces the unconditional behaviour; `never` disables them. The status bar cycles this setting. |
| `arxmlScope.diff.semanticMatching` | boolean | `true` | Pair renamed modules and containers as one changed row. The diff toolbar toggle changes only the current panel. |

An open panel re-renders when `arxmlScope.ecuc.editor` changes; you do not need to reopen the file. A
definition saved anywhere in the workspace re-renders the open panel as well, and the diagnostic
collection is recomputed after every index change.

## Limitations

- Only AUTOSAR ECUC-Values files are supported by the editor. Other `.arxml` files stay in the text
  editor, but they still contribute packages, elements and definitions to the workspace index and get
  definition symbols, links, hover and references.
- The editor does not impose a size cap; it warns above
  **`arxmlScope.ecuc.largeFileLimitMB`** (20 MiB by default) and again above 50 MiB. The warning is
  informational: **Open Anyway** opens the editor and the warning is not re-evaluated on edits or
  refreshes. A very large file can take a long time to open and use a lot of memory; the measured
  cost is in `docs/contributor/BENCHMARKS.md`.
- The ECUC editor is a custom document, not a synchronized extension-host text document, so it does
  not inherit VS Code's 50 MB text-document ceiling. The warning above is the extension's own open
  cost warning; **Open Anyway** opens the same editor and the file is still indexed when opened.
- The index is in memory only and is rebuilt on activation. There is no persisted cache.
- Validation checks ECUC-Values instances against indexed definitions. A definition file is used as
  data; its own schema is not validated.
- Definition resolution refuses an ambiguous suffix. Vendor-specific variant merging is not performed;
  copies of one identity resolve to the referencing file's copy or to every copy for navigation. When
  several definition bodies share one path, Details shows `N definitions found` and does not pick one.
- Validation is a full workspace pass after the debounce; a very large workspace can still take a
  moment before the Problems panel updates. The diagnostic caps keep the panel bounded.
- The index reads saved bytes from disk, not open editor buffers, so an unsaved edit in a
  module-definition file is picked up only after it is saved. It also uses Node file-system paths, so
  virtual workspaces are not indexed.
- The index decodes UTF-8. An ARXML file that declares UTF-16 or a legacy encoding may be skipped or
  indexed incorrectly.
- A file matching `arxmlScope.index.exclude` stays editable as text but gets no outline, definition,
  references, links, hover or diagnostics from the extension.
- A save updates only that file's element and reference contribution. A value or reference edit updates
  that file's reverse-reference map in place, so **Find References** answers immediately. A structural
  edit (a module/container added, removed or renamed, or a changed `DEFINITION-REF`) invalidates the
  reverse map, and the next **Find References** rebuilds it; a very large workspace can pause briefly on
  that first query.
- The Document is not a free text buffer: only parameter values and container short names are typed
  directly, while definition refs and structural changes use Details or the row context menu. Other
  text is restored if edited.
- CDATA-backed values are displayed but cannot be edited.
- Conditions are evaluated for display only; the extension does not rewrite or remove disabled nodes.
- The page follows the editor theme for colours and fonts. Search uses fixed highlight tiers because
  theme find-match colours may be transparent; high contrast/forced-colours uses outlines instead of
  fills.
- Large files stay virtualized, but browser layout and paint cost is not eliminated; very large files
  still take longer to scroll and fold.
- Line numbers follow display lines, not XML source lines, so a folded line's number is skipped
  rather than mapped to an XML line.
