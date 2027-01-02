# Changelog

All notable changes to the ARXML Scope extension will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.21.0] - 2027-01-02

### Changed

- Editing a file while the semantic diff is open refreshes only the changed side's engine document instead of reopening both sides
- Large ECUC files stay usable while their rows stream: arriving rows append incrementally and you can scroll, inspect and edit visible rows while `parsing N/M rows` continues

### Fixed

- Unmatched sibling rows in the semantic diff view align side by side instead of rendering as separate one-sided blocks
- `Show diff` collapses unchanged content even when the cursor or selection is on identical text, including from either pane and after `Swap sides`
- Folding one-sided content in the diff view no longer leaves stacked diagonal gap lines on the opposite pane
- Copying a same-length block in the diff view no longer reports a rebuild error

## [0.20.0] - 2026-12-18

### Added

- ECUC Values documents stream rows from the engine in batches, painting the first rows while parsing continues with a `parsing N/M rows` progress indicator
- Workspace indexing prioritizes the active file and related files ahead of the remaining workspace and skips unchanged files on later rebuilds
- Cross-file definition details refresh only for the selected node, and the semantic diff reports budget-limited or fallback pairing with a match-mode switch in the notice
- Validation status and tooltips report demand, rebuild and deferred-pass counts

### Changed

- Opening and indexing large ARXML files uses chunked transfers, and workspace rebuilds process files in bounded windows
- Interactive navigation and search requests take priority over background index work, and demand files jump ahead of background batches within a rebuild
- Validation passes wait for a complete index rebuild and settle only when the index revision or validation settings change
- Localized structural ECUC edits reparse only the affected module or container, falling back to a full reparse when the edit crosses node boundaries

### Fixed

- Closing a large-file editor no longer leaves the extension stuck: panel and document disposal releases borrowed engine documents, and Reload or Restart recovers a failed engine
- Find requests always settle, an unavailable host lookup answers with an error instead of hanging, and disposed panels no longer produce unhandled rejections
- Repeated identical find queries are answered from a revision-keyed cache, while stale results after an edit are discarded and the revealed query is re-asked
- Index notifications no longer repaint the open document, and superseded or cancelled rebuilds do not publish stale rows or overwrite newer results
- Localized structural patches now include updated sibling positions and sizes, matching a full parse

## [0.19.0] - 2026-12-13

### Changed

- The engine no longer applies a process-state transition it has not declared, so a shut-down engine cannot be reported as running again and a process that exhausted its restarts cannot skip the restart step
- The ECUC Values inspector and the conditions list track which row is being edited in one place, so a row can no longer be treated as editing and as not editing at the same time

## [0.18.0] - 2026-12-09

### Changed

- Document symbols, go-to-definition, find references, document links and hover are answered by the Rust engine, with the TypeScript text logic kept only as the parity oracle

### Removed

- macOS support: the extension and its engine now target Windows x64 and Linux x64 only

### Fixed

- Opening a large ARXML file in a workspace with other large files no longer fails the engine, and search stays available

## [0.17.0] - 2026-12-08

### Added

- `ARXML Scope: Show Validation Status` reports the current state, the last pass outcome, its counts and the last error
- `arxmlScope.validation.timeBudgetMs` sets the wall-clock budget of one validation pass (default 60 s, `0` for unlimited)
- `arxmlScope.ecuc.editor.largeFileMB` shows one informational notice for ECUC Values documents above the threshold (default 50 MB)

### Changed

- Workspace validation shows files, elements and elapsed time in the status tooltip and ends every pass with a published, incomplete, failed or disabled result
- Index notifications coalesce into one queued rerun instead of cancelling and restarting the whole pass, and a pass waits briefly for the engine queue instead of racing it
- The ECUC Values editor paints its shell before the first scan, and a reference-dense 196,000-row file builds its rows in under a second instead of about 45 seconds

### Fixed

- The `validating...` status bar spinner no longer stays visible when a pass is superseded, fails, times out or the workspace is empty
- Opening a very large ECUC Values file no longer leaves a dead tab or freezes the extension host

## [0.16.0] - 2026-12-04

### Added

- ECUC Values files of any size are indexed when opened explicitly, even above the background index size cap, so navigation and validation work in them
- The semantic diff handles large files on both sides, with copy, save, search and reveal available

### Changed

- Every ARXML file opens in the ECUC Values Editor regardless of size, with the same editing, save, undo/redo, validation, navigation, search and diff as smaller files; the text editor is only an explicit **Open With…** choice
- The semantic diff warns above 50 MiB per side and continues with **Open Anyway**
- The **ARXML Scope** context menu keeps open actions in their own top section and compare actions in their own section

### Removed

- The **Reveal in ECUC Editor** command

## [0.15.0] - 2026-12-03

### Added

- Compare the current ARXML file with any Git revision, including HEAD, a local branch, a tag or a recent commit; the revision side is read-only
- Compare two folders of ARXML files and open any changed, added or removed file in the diff
- Export the active diff summary and changed rows as Markdown or JSON
- Show Engine Status now reports the native engine's resident memory on Windows and macOS as well as Linux

### Changed

- The ECUC Values editor and diff support documents up to 20 MiB; larger files open in the text editor with a clear message instead of risking extension-host memory exhaustion
- Editing a large ARXML file retains far less source text and applies edits much faster by replaying the document text on demand
- The webview loads Monaco from shared ESM chunks, shipping roughly 45% less JavaScript and cutting cold boot by about 215 ms
- Workspace parsing, indexing and cross-file navigation now run only in the Rust engine; the TypeScript workspace index and its runtime fallback are gone
- The 59 MiB benchmark workspace builds its index in about 0.1 s instead of 2.15 s and retains about 30 MiB instead of 164 MiB

### Fixed

- A document that crashes the engine is quarantined and can be reloaded without closing or invalidating every other open editor
- Conflicting cross-file ECUC copies are compared only under the same effective system condition, so variant files no longer produce false conflict warnings
- Boolean and numeric value validation accepts and rejects the same values on the TypeScript and Rust paths

## [0.14.2] - 2026-12-03

### Fixed

- Opening the ECUC editor no longer blanks the page from a double webview API acquisition during boot
- Changing a system condition again visibly dims the affected container and its descendants in the editor
- Committed condition values and the `unknown` state share one aligned value column in the Conditions panel
- Diff hunks no longer run from one container's closing brace into the next container's header; each hunk stops at its own node
- A paired container that becomes empty keeps its header in context; the removed content is painted inside the container

## [0.14.1] - 2026-12-02

### Fixed

- Invalid ECUC values can be undone and redone locally before they reach the document
- Opening the ECUC editor no longer reports a failed page while a slow Monaco start is still in progress
- A stalled Monaco worker load now falls back instead of blocking the editor from opening

## [0.14.0] - 2026-12-02

### Added

- Indexed enumeration parameters offer a Details value selector with the definition literals and an explicit unknown-value option

### Fixed

- Multiplicity no longer counts one definition under different parent containers, and duplicate index declarations of one instance count once
- Identical cross-file ECUC copies no longer produce duplicate diagnostics, while conflicting copies are reported once as an error

## [0.13.0] - 2026-12-02

### Added

- Editable values and short names show a hint on hover, so the editable parts of a row are visible before typing

### Changed

- ECUC editor edits reach the open document as you type, making VS Code's own dirty dot the only unsaved-changes indicator
- Only values and short names accept typing; the rest of the document is read-only and explains why on a blocked keystroke
- Undo and redo of edits made in the ECUC editor update the value immediately while the document catches up

### Fixed

- Saving a collapsed module or container no longer expands it
- Typing on read-only ECUC text keeps the cursor in place instead of moving it into a nearby value or short name
- Saving waits for queued undo and redo steps, so the file matches the final visible state

### Security

- Updated the development toolchain's `minimatch` to a patched release, closing a denial-of-service advisory for long wildcard patterns
- Updated the development toolchain's `glob` to a patched release, closing an ignore-pattern expansion advisory

## [0.12.0] - 2026-12-02

### Added

- Copied rows carry a modified-line marker in the margin in the diff and in the ECUC editor until the file is saved
- Undoing a copy, or typing over a copied row, clears only that row's marker while other copied rows keep theirs
- A draft whose node disappeared shows a persistent notice with `Discard draft` and `Reload`, and saving stops instead of resending it

### Changed

- A merge copy updates only the changed rows, so the comparison keeps its scroll, folds, selection and pane split instead of rebuilding
- The diff toolbar keeps `Context`, `Semantic`, `Strict`, `Merge` and `Swap sides` labelled down to 1040 px, shows the change count, and draws `Context` disabled and unpressed while `Show all` makes it inert
- The sidebar toggle reads as quiet chrome instead of a full-strength pressed option
- The unsaved-changes marker sits after `Collapse` and `Expand`, so it no longer moves them when a draft appears
- Editing a short name or definition ref in a large ARXML updates only the affected node instead of re-parsing the whole document
- Saving a large ARXML no longer re-reads and re-parses the file for the workspace index; the index follows the open document

### Fixed

- `Ctrl+S` in the semantic diff saves the focused modified pane instead of doing nothing
- Comparing with a deleted first file names the missing file, keeps the selection and opens no empty panel
- An invalid edit shows one reason beside the field and keeps the toolbar to a compact state instead of repeating it in the status line
- `Decimal`, `Hex` and `Binary` follow the typed draft, or read `last accepted value` while it cannot be formatted
- Toolbar labels stay readable in light and high-contrast themes
- Find reports a numeric `1 of N` count after an engine search instead of `? of N`
- Engine activation failures appear once, in plain language, with details in the `ARXML Scope` output channel
- A stale diff side names the side, says it stopped updating and offers `Reload comparison`
- A merge refusal names the missing module and offers `Reveal module`
- A gate refusal opens the text editor it promises instead of leaving the document unopened
- The index tooltip gives each skipped file's reason and names `arxmlScope.index.maxFileSizeMB` with the configured limit
- `revealMode: replace` closes the ECUC editor tab so one tab remains
- Renaming a container updates its descendants' ids and paths, so nested rows no longer keep stale identities

## [0.11.0] - 2026-11-26

### Added

- The Rust engine restarts automatically after a crash with bounded backoff, reopens live documents and keeps their ids
- `ARXML Scope: Show Engine Status` reports the engine state, pid, uptime, restarts, memory and last error, and can restart the engine
- Documents above the 64 MiB frame limit open through a chunked upload up to a 512 MiB cap, so large ECUC files can be diffed and edited
- Replace and Replace All update validated parameter values and container short names in the document view, with preserve case and no write when the engine refuses
- The editor supports direct typing of parameter values and container short names with local drafts, undo/redo, coalesced saves and an unsaved-changes marker; definition-ref edits remain in Details and structural edits stay in the row menu
- Diff panes resize by dragging the divider and reset to 50/50 on double-click, in Merge and non-Merge modes, including after Swap
- Both diff panes support folding; Collapse/Expand folds both sides, including removed/added containers
- Folded diff rows keep their full node header and fold hint, synchronize across panes, mark hidden differences only when the container exists on both sides, and hide one-sided diagonal fills inside the fold; the sticky header shows the full parent header

### Changed

- Starting on an unsupported platform now names the packaged engine targets instead of failing with a missing-binary error
- The ECUC editor and semantic diff use the real VS Code editor and diff editor, with native selection, scrolling, folding, word wrap, minimap, sticky scroll and syntax colouring
- The ECUC editor inherits the configured VS Code editor font, wrapping, minimap, sticky scroll, guide and cursor settings
- The diff view renders each side's own ECUC document in the VS Code diff editor, with native line changes, word-level spans, diagonal gaps for a missing side, the overview ruler and unchanged-region widgets
- The diff view exposes VS Code's hover hunk gutter: `Copy Block to Left` and `Copy Block to Right` copy through the existing merge path. A one-sided hunk offers both directions, copying from the empty side deletes the block, and the arrows stay centered on their hunk
- Find in the editor and diff uses Monaco's native widget; its match list, count and replace plans still come from the Rust ARXML search, opening it no longer shifts the diff scroll, and its button tooltips stay stable
- The ECUC syntax palette separates container types, parameter and reference names, values, metadata and comments, and uses the preprocessor palette for condition names, operators and literals
- Search highlights map each Rust field offset onto the synthetic line, so the native count, navigation and Replace target only real ARXML matches
- Typing and deleting in the ECUC editor or Details stay local until `Ctrl+S`; a save writes one coalesced edit per changed field, waits for every acknowledgement and then saves
- A multi-line paste into an ECUC value is inserted as one line with `\n` escapes instead of being discarded
- The diff title strip is one flexible bar with a separator instead of a fixed 50% divider, and the visible label no longer appends the raw schema number
- The diff toolbar keeps **Swap sides** in the left action group after **Merge**, with the match status on the right
- The ECUC editor toolbar keeps Collapse and Expand on the left and the Sidebar toggle on the right

### Removed

- The custom Document renderer, roving row keyboard, Space-to-select, type-ahead and semantic multi-row copy are replaced by native editor behavior
- The custom diff margin, blank placeholder rows and glyph merge arrows are replaced by the native VS Code gutter and diagonal gaps

### Fixed

- A bulk rename whose names share no token now pairs containers in the semantic diff, including when new containers sort before the renamed block

## [0.10.0] - 2026-11-15

### Added

- Merge two ARXML configurations directly in the diff panel: a toolbar `Merge` toggle, copy arrows in both directions, and `Alt+←`/`Alt+→` for the focused row
- Missing parent containers are created when a copied element's target lacks them; a module copy that would duplicate a short name, or a copied element whose target has no `DEST`, is refused
- Copied blocks adopt the target file's line endings, so an LF block copied into a CRLF file does not mix endings
- The pane label of a document edited by a copy shows `•` until it is saved

### Changed

- The ARXML core now runs as a separate Rust engine process, which the extension requires at startup
- Committing a value in the ECUC editor updates the value row and the ARXML source immediately, instead of re-scanning and re-rendering the whole document

### Fixed

- Diff line-number status rails sit beside the digits on both panes instead of crossing the number or appearing at the window edge
- An invalid numeric character reference in an ARXML value stays verbatim instead of aborting the scan
- Search reflects a patched row immediately after a value edit, instead of waiting for a full document refresh
- Editing the same value twice in a row plans against the new value span instead of the previous one

## [0.9.0] - 2026-11-12

### Added

- Collapse all and Expand all controls in the semantic diff toolbar
- VS Code-style line-number gutters in the Document view and both diff panes, numbered by display row with a per-pane diff status tint
- A small change dot on collapsed diff containers whose hidden subtree contains a change
- A sidebar visibility toggle that hides or shows the whole sidebar and restores its last active tab
- Native text selection and copy in the Document view, without line numbers or sidebar chrome; a multi-row selection copies one line per row at the tree's 4-space-per-level indent

### Changed

- Document **Collapse**/**Expand** and diff **Collapse all**/**Expand all** keep the focused, selected or current search row at its viewport position instead of jumping; a row hidden by a collapse anchors to its nearest visible ancestor, and Expand restores it without moving the selection or current match
- **Find References** no longer rebuilds the full reverse-reference map after a value-only save; a structural change (an added, removed or renamed module/container, or a changed `DEFINITION-REF`) keeps the lazy full rebuild as the correctness fallback
- One numbered blank module gap separates module groups in the Document and both diff panes; it is inert and never a change row
- The schema/package header is separated from the module content by one blank line instead of a horizontal rule in the Document and diff views
- Semantic diff now matches bulk renames of hundreds of containers quickly and reports when a comparison is limited by its work budget or a large definition group
- Contributors install with Node 24 and npm 11 or newer; an older npm fails with a clear version message instead of a lockfile error
- Releases now require the native Rust core addon and include builds for Linux x64, Windows x64 and macOS x64/arm64
- The Document Collapse, Expand and Sidebar controls use the same icon-over-label style as the diff toolbar
- Double-clicking Document text selects it instead of revealing the source; a single click on a value still opens Details after a short multi-click guard
- Search matches use a calmer amber fill while the current match stays clearly stronger

### Fixed

- The selection and selected-subtree highlight keep a stable width in the Document and both diff panes instead of shrinking to the longest rendered row
- Search highlights the `schema` and `package` header keyword, and the current header uses the strong highlight tier
- Semantic diff no longer turns a large renamed definition group into removals plus additions; an oversized group learns the rename before pairing
- A near-tie at scale stays unpaired instead of becoming a guessed pair, while containers with identical children still pair by name and position

## [0.8.0] - 2026-11-07

### Added

- The workspace index reads UTF-8 with or without a BOM, UTF-16LE and UTF-16BE with a BOM, and files that declare ISO-8859-1, windows-1252 or US-ASCII; unsupported encodings are skipped and reported

### Changed

- A save updates only that file's index contribution instead of rebuilding every lookup
- **Find References** answers from a reverse-reference map, so repeated queries no longer scan the whole workspace
- Outline, document links and hover reuse a cached scan for the open document
- Validation runs in short slices and shows `ARXML Scope: validating…` in the status bar, and a newer index change cancels the running pass

### Fixed

- Semantic diff now pairs renamed containers whose children embed the old name, including a single renamed container, instead of showing one removal and one addition
- Semantic diff now pairs a renamed module as one changed row instead of a removal plus an addition
- Containers with identical children and index-ordered names now pair by name and position
- A semantic group above the pair limit now uses a name/position fallback and reports containers it could not pair instead of silently skipping them
- A file saved while a full rebuild is reading is no longer overwritten by the rebuild snapshot

### Security

- Updated the development toolchain to `minimatch` 11.0.5, closing a globparts denial-of-service
- Updated the development toolchain to `glob` 14.0.4, closing an `AbortSignal` cancellation bypass

## [0.7.0] - 2026-11-05

### Added

- Copy-aware reference resolution: a target declared in several files resolves to the copy in the referencing file, and **Go to Definition** / **Find References** expose every copy instead of guessing
- `arxmlScope.index.exclude` for workspace-relative globs (`**/_fwd/**`, `**/_out/**`, `**/_gen/**`) that keeps generated or duplicate trees out of the index, validation, navigation and text-editor features
- `arxmlScope.validation.crossFileRules` (`auto` / `always` / `never`) so a workspace without ECUC definitions stays quiet; the status bar shows the mode and cycles it
- `arxmlScope.validation.maxDiagnosticsPerFile` and `maxDiagnostics` caps, with one summary diagnostic per file that reports hidden problems
- `arxmlScope.diff.semanticMatching` for renamed-container pairing; the **Semantic** / **Strict** view group switches immediately between the cached views and renamed containers stay one changed row without a special marker
- A default-on **Context** toggle that keeps five unchanged lines above and below each change, plus expandable split lines that reveal the hidden runs in Show diff

### Changed

- The diff toolbar is now a grouped icon-over-label strip: **Show all** / **Show diff**, **Context**, **Semantic** / **Strict** and **Prev diff** / **Next diff**, with **Swap sides** centered over the pane divider and Search on the right
- Schema and package lines are document content in both the docs and diff views: they scroll, search and receive focus like document rows instead of staying pinned
- The diff uses one shared virtual-scroll surface with one vertical bar and one synchronized horizontal bar per pane; the file name stays fixed above it, the scrollbar thumb and drag match the rendered lines, and the title divider stays aligned with the pane split
- The diff shows `Loading comparison…` until the first comparison arrives instead of flashing `No differences`

### Fixed

- Validation no longer reports parameter-value or non-ECUC `DEST`s as broken references, and a duplicate AR path across generated copies is one `information` diagnostic with related locations instead of thousands of errors
- Multiplicity is counted inside one file and one owning parent, so cross-file copies are not summed
- Empty values and AUTOSAR boolean/float literals (`0`/`1`, `INF`, `-INF`, `NaN`) are accepted; required `ECUC-ADD-INFO-PARAM-DEF` children and required children with a `DEFAULT-VALUE` are no longer missing
- Missing definitions are grouped at the highest missing ancestor (or the missing module definition) with an instance count
- **Details** reports `N definitions found` when several definition bodies share a path instead of silently dropping the definition block
- Added diff rows use the same bold leading edge as removed rows
- The diff pane chevron and collapsed `{ ... }` marker follow the live `aria-expanded` state, and selection uses the same document-tree treatment in both panes
- Validation no longer reports AUTOSAR split-file container copies as duplicate names or variant alternatives (`VARIATION-POINT`/`SW-SYSCOND`) as multiplicity violations
- `WITH-AUTO` required children are no longer reported missing, and same-definition local merge copies resolve instead of appearing ambiguous

## [0.6.0] - 2026-11-03

### Added

- Cross-file **Jump to target** for references, with a **Find references** action that lists every indexed instance and reference and reveals the chosen hit
- ECUC validation diagnostics for broken references, `DEST` mismatches, duplicate short names, out-of-range or wrong-typed values, multiplicity violations, missing definitions and missing required containers, parameters or references
- Per-rule validation severity settings, including `off`, and an `arxmlScope.validation.enabled` switch
- Plain-text editor support for ARXML: outline and breadcrumbs, **Go to Definition**, **Find References**, clickable `*-REF` links and hover with definition type, range, multiplicity and description
- Validation diagnostics in the Problems panel and as text-editor markers

### Changed

- A reference that cannot be resolved across the workspace now shows the reason in **Details** instead of silently hiding the jump action
- Definition details refresh when a definition file is saved, and validation is recomputed after every index change

## [0.5.0] - 2026-11-03

### Added

- An in-memory workspace index over every `.arxml` file, rebuilt on activation and kept current as files are created, saved or deleted
- A status bar item showing how many files are indexed, with element, reference, definition and package counts in its tooltip and a click action that rebuilds the index
- ECUC definition details in **Details** for modules, containers, parameters and references: declared type, range, default, multiplicity, enumeration values, destination type and description
- Definition provenance in **Details**, naming the module-definition file that supplied the resolved data
- `ARXML Scope: Rebuild Workspace Index` and the `arxmlScope.index.enabled` / `arxmlScope.index.maxFileSizeMB` settings

### Changed

- A saved module-definition file refreshes definition details in an already open ECUC editor
- Module-definition files are indexed as data even though they still open in the text editor

## [0.4.0] - 2026-11-01

### Added

- A resizable right sidebar with **Details** and **Conditions** tabs, collapsible sections and saved layout
- A single scrolling **Details** section showing the node, value and formats, reference, conditions and annotations, with Jump to target and Reveal in source
- Recoverable ECUC warnings beside the Conditions or Details panel they belong to, while page errors go to the webview debug console
- A **Search** field that runs on Enter, streams matches, highlights all and the current match, and moves with wrapped previous/next; it sits last in the toolbar with a fixed count slot
- Search covers the label, value, short name, variant, context, condition and annotation, and stays responsive on large files
- A **Conditions** panel that lists every `SW-SYSCOND` constant, stores values per workspace, dims rows disabled by a false condition, auto-discovers constants that can be edited, and keeps icon-only Edit/Save/Cancel actions; only manually added rows can be removed
- A condition chip tooltip that lists each referenced constant and its entered value, one per line, with `(not set)` for missing values
- Annotations render as italic comment lines directly above their node
- Condition expressions use distinct token colours, stay compact in the tree and wrap fully in **Details**
- A read-only semantic diff with aligned panes, **Show all** / **Show diff only**, Enter-driven Search, **Prev diff** / **Next diff**, **Swap sides**, reveal-in-source, live refresh and no blank line between modules
- The diff renders each file's schema/package header, annotations, braces and bracket guides with the Document colours and typography, and the header scrolls with the content
- Changed diff rows highlight the exact words that changed in both panes, with removed/inserted colours and search marks kept visible
- Selecting a container highlights the annotations of its whole subtree in the Document view and in both diff panes, with the same selection mirrored across panes
- Each diff pane has its own native vertical and horizontal scrollbars, unclipped; moving either pane or bar keeps both synchronized
- Swap resets only the horizontal offset while the vertical position is preserved
- Shift+wheel over either diff pane scrolls both horizontally
- Same-named files are disambiguated by their shortest differing path in the diff title and pane headers
- The diff toolbar keeps view and difference controls on the left, **Swap sides** centred and Search on the right
- One shared `DocumentTreeView` component renders the Document view and each diff pane, with an independent virtual window per pane
- A right-click **Duplicate** / **Delete** menu on container and parameter rows, with confirmation and one undoable edit
- An `ARXML Scope` context submenu for `Open with ECUC Editor` and `Reveal in ECUC Editor`

## [0.3.1] - 2026-10-29

### Fixed

- The ECUC editor now loads in a packaged install instead of failing to start with a webview error and an empty tree

## [0.3.0] - 2026-10-29

### Added

- Container `Short name` and `Definition` are editable in the details panel, each written as one undoable edit that leaves the tag, `DEST` and surrounding bytes untouched
- The details inspector is open on first paint, and an explicit hide or show is still remembered
- Distinct Collapse and Expand toolbar icons that show the direction each control moves the tree

### Changed

- A refused field edit is shown beside the field in the details panel instead of repeating under the filter bar; the toolbar notice remains the fallback when the panel is hidden

### Fixed

- A page that fails to start now reports the error in the ECUC editor notice and names the `Developer: Open Webview Developer Tools` command
- Variation-point conditions that embed a `SYSC-REF` inline now show the constant name instead of `( ==0)`

## [0.2.0] - 2026-10-28

### Added

- A new extension icon, shown in the Marketplace listing and the Extensions view

## [0.1.0] - 2026-10-28

Initial ECUC editor release.

### Added

- An opt-in ECUC-Values editor for `.arxml` files, available from the command palette, Explorer and editor context menus, and *Open With…*
- A Document view with editor-style folding, bracket guides, collapse/expand, filtering and virtual scrolling
- A details panel that shows the AUTOSAR type, Decimal/Hexadecimal/Binary values, target, context, conditions and annotations
- Type-aware parameter editing: integer/hex/binary literals, decimal floats, a Boolean selector and text values
- Same-file reference navigation through the details **Jump to target** action
- Reveal in source and Source → ECUC editor navigation
- Ordering and sort-exception settings matching the legacy ARTEXT tool
- Validation before every write, with refusals that keep the file unchanged
- Read-only CDATA values and no derived files, caches or indexes beside user files
