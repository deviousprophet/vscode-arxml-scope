# VS Code diff parity

The ARXML diff is a modified VS Code 1.148 diff view. The gutter, hunk toolbar, sash,
overview ruler, unchanged widgets, indicators and native body paint come from the pinned
`monaco-editor` package. Only the ARXML toolbar, the synthetic ECUC documents and the two
copy actions are ours. The composed page contract is in [`monaco.md`](./monaco.md); user
behaviour is in [`docs/user/DIFF.md`](../../../docs/user/DIFF.md), and contributor setup
links this manifest from [`docs/contributor/DEVELOPMENT.md`](../../../docs/contributor/DEVELOPMENT.md).
The repeatable procedure for moving the pin, rebasing the patch and rebuilding this
manifest is [`monaco-upgrade-runbook.md`](./monaco-upgrade-runbook.md).

## Pinned release

| Item | Value |
|---|---|
| VS Code | `1.148.0` |
| `monaco-editor` | `0.58.0` |
| npm integrity | `sha512-Lj5hlfT4zdM5GSG9VxTHslWnwibGBvO6d9Mq/+9zmb1CkTZnib4+uAZUKl1zg+tMHRgY2OGax6hHKZNBtldR1g==` |
| package pin | `package.json` `dependencies.monaco-editor = "0.58.0"` |

`src/test/webview/diffCodeParity.test.ts` asserts the version, integrity and file hashes
below. A dependency bump fails that test until the manifest is updated and the new
surface is reviewed.

## Upstream files

| Path under `node_modules/monaco-editor/esm/vs/` | SHA-256 |
|---|---|
| `editor/browser/widget/diffEditor/features/gutterFeature.js` | `10c7844a7548302422f400538f12bc886b5e1474b8926ecea4478d0806de7442` |
| `editor/browser/widget/diffEditor/components/diffEditorSash.js` | `0ada5415d0c7716760816f11f9b01a12f2f508cf511e49dee2a5d30c1fcdd5a3` |
| `editor/browser/widget/diffEditor/diffEditorWidget.js` | `b7095044c8e7e01a9b4a5aeb105c9502aa90bc32cbed0042f0a0a809fc2afc3a` |
| `editor/browser/widget/diffEditor/diffEditor.contribution.js` | `9439f2380523da7676888d422a9d9b214ecd53c3357b7276b79de116b8afd7da` |
| `editor/browser/widget/diffEditor/components/diffEditorViewZones/diffEditorViewZones.js` | `bc8db1ed0088640358bab899b7d786bdcc814587114ef59d13845f03ce935563` |
| `platform/actions/browser/toolbar.js` | `0dd39ab76a6afb8d0d47c925cb934a2ddf10deb2d3e86f70cb2c2e88c5950de3` |

`gutterFeature.js`, `diffEditorViewZones.js` and `toolbar.js` are the **patched** files. The
other three are the unmodified release files. Hashes are computed over LF text so a CRLF
checkout matches the Linux CI runner.

## The checked-in patch

`patches/monaco-editor+0.58.0.patch` is applied by `patch-package` from the
`postinstall` script. It changes three upstream files:

- `gutterFeature.js` creates a scoped context-key service per `.gutterItem`, exposes the
  hovered hunk as `__arxmlGutterItem` and initialises `arxml.copyLeftAvailable` /
  `arxml.copyRightAvailable` from `globalThis.__ARXML_GUTTER_AVAILABILITY__`.
- `toolbar.js` lets the hunk toolbar use that scoped context-key service instead of the
  global one.
- `diffEditorViewZones.js` makes the side-by-side filler view zones fold-aware:
  it recomputes on `onDidChangeHiddenAreas` from both inner editors, measures visible
  line counts (`visibleLineCountInRange`) instead of model line counts, uses them for
  single-line outside-diff heights as well as hunk heights, anchors each filler on a
  visible line (`visibleLineAnchor`), suppresses zero-delta zones and hides fillers
  with `showInHiddenAreas: false`. It also skips the inline deleted-code zone when the
  original side has no visible lines and anchors that zone on the visible line. Top
  padding and moved-text alignments follow the same visible-line anchors so folding
  leaves no stacked diagonal gap.

The stock `DiffToolBar` uses one menu context for every hunk. Without the patch, hiding
one impossible copy direction would hide it for every hunk. The patch is deliberately
scoped to the gutter toolbar and folded fillers; it does not change the diff algorithms,
row model or host protocol.

A fresh `npm install` / `npm ci` must run `patch-package`; if the patch does not apply,
the gutter audit fails and `diffCodeParity.test.ts` fails on the file hashes.

## Our adapters

| File | Responsibility |
|---|---|
| `src/webview/diffMonaco.ts` | Creates the diff editor with `renderGutterMenu`, `enableSplitViewResizing`, `renderSideBySide`, `readOnly`, native indicators/ruler and the per-side models. Re-enables folding on both inner editors. |
| `src/webview/monaco/diffGutterActions.ts` | Registers exactly two commands and two `MenuId.DiffEditorHunkToolbar` items: `Copy Block to Left` / `Copy Block to Right`, with the scoped `ContextKeyExpr`s. |
| `src/webview/monaco/diffGutterAvailability.ts` | Sets the per-item context keys from the hunk mapping and the displayed side; publishes a preview/debug snapshot. |
| `src/webview/monaco/monacoInternals.d.ts` | Types the pinned internal imports used by the adapter. |
| `src/webview/monaco/synthetic.ts` | Builds the left/right ECUC documents and line-key maps; zips unmatched sibling subtrees by ordinal within each parent and blank-pads shorter aligned blocks. |
| `src/webview/monaco/diffNavigation.ts` | Computes hidden unchanged ranges and the first visible change line for cursor normalization when Show diff collapses unchanged content. |

No custom margin, arrow overlay, glyph merge arrow, placeholder mask, selection/subtree
tint or semantic ruler decoration remains. `diffCodeParity.test.ts` scans the webview
TypeScript and CSS for those class names.

## Intentional deviations

- **Folding is enabled in both diff panes.** VS Code's diff editor disables folding on
  its inner editors. This is the intentional modified feature: the ARXML Collapse/Expand
  toolbar actions call `editor.foldAll` / `editor.unfoldAll` on both sides; visual
  checks in the Extension Development Host cover the visible-row round trip.
- **The ARXML toolbar stays.** VS Code's editor-title diff toolbar, the selection hunk
  toolbar and the accessible diff viewer are out of scope.
- **Per-side synthetic body with display alignment.** Each side owns its module gaps,
  comments, cells and braces. Inside a parent, consecutive unmatched sibling subtrees
  are zipped left-versus-right by ordinal and the shorter block is blank-padded with
  unkeyed lines, recursively, without changing row keys, statuses or engine matching;
  excess subtrees in a mixed run are blank-padded on the other side too. Unmatched rows
  are never paired across different parents. Pure one-sided documents keep their own
  shapes and Monaco's native diagonal view zone; no numbered placeholders are used.
- **Scoped hunk availability.** Both copy directions are offered on a one-sided hunk; the
  empty-side action deletes from the owning side. Hunks with no semantic row expose none.
  The patch above makes that per-hunk rather than global.

## Verification

- `src/test/webview/diffCodeParity.test.ts` — pinned version/integrity, upstream hashes,
  patch contents, page options, exactly two action registrations and no legacy classes.
- `src/test/webview/syntheticDocument.test.ts` — per-side line counts, keys, folding,
  aligned unmatched sibling runs, blank padding and no cross-parent pairing.
- `src/test/extension/diffIncrementalRefresh.test.ts` — per-side incremental refresh,
  copy patch path, stale generations and affected-side reopen fallback.

Acceptance is code/DOM evidence, not a reference screenshot or pixel diff.
