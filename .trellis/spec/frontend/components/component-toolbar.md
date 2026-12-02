# Component Spec — Toolbar

> Built from `component-template.md`. Owns the editor and diff toolbar strips.

## Scope / Trigger

Owns `src/webview/components/toolbar/` (`toolbar.ts`, `toolbar.css`): the toolbar layout primitives,
shared button classes and the editor/diff control arrangement. Hosts own the actions and state.

## Layout

```text
src/webview/components/toolbar/
    toolbar.ts       markup builder + control wiring
    toolbar.css      component styles
src/webview/editorMonaco.ts / diffMonaco.ts
src/test/webview/components/toolbar.test.ts
```

## Contract

```typescript
export interface EditorToolbarCallbacks {
    onCollapseAll?(): void;
    onExpandAll?(): void;
    onToggleSidebar?(): void;
}
export function renderEditorToolbarHtml(searchHtml: string): string;
export class EditorToolbar {
    constructor(callbacks?: EditorToolbarCallbacks);
    mount(): void;
    setSidebarHidden(hidden: boolean): void;
    setStatus(block?: DirtyBlock): void;
}

export interface DiffToolbarCallbacks {
    onViewAll?(): void;
    onViewDiff?(): void;
    onPrev?(): void;
    onNext?(): void;
    onCollapseAll?(): void;
    onExpandAll?(): void;
    onSwap?(): void;
    onMatchMode?(semantic: boolean): void;
    onContext?(active: boolean): void;
}
export function renderDiffToolbarHtml(searchHtml: string): string;
export class DiffToolbar {
    constructor(callbacks?: DiffToolbarCallbacks);
    mount(): void;
    setViewMode(changesOnly: boolean): void;
    setSwapped(swapped: boolean): void;
    setMatchMode(semantic: boolean, pending?: boolean): void;
    setChangeSummary(summary: string): void;
    setContext(active: boolean): void;
}
```

## Rules

- One row; no wrapping. Every Document action and every diff button uses `.tool.diff-tool` with an
  18px icon over a small label.
- Editor order: Collapse, Expand, blocked status, flexible slot, Sidebar toggle on the right.
- Diff order: left `Show all / Show diff`, divider, Context, divider, `Semantic / Strict`, divider,
  Prev, Next, divider, Merge, Swap, divider, Collapse, Expand; status on the right.
- The Context toggle is disabled while Show all is active.
- Buttons use the shared `.tool`/`.sb-btn`/`.nav-btn` primitives; no one-off styles.
- Host wires actions through callbacks; the component never mutates host state.

## Behaviour

- Editor strip: `#collapse-all`, `#expand-all`, `#editor-dirty-status`, then the flexible slot, then
  `#toggle-sidebar` on the right. `#editor-dirty-status` is hidden while the document is only
  dirty: the native TextDocument dot is the one unsaved-changes indicator. It appears only for a
  blocked/invalid or stale-row state (error/warning classes), via `setStatus(block?)`.
  The search field is always the last control in its own bar. `#toggle-sidebar` is
  stateful (`aria-pressed` true when the sidebar is visible, dynamic `Hide sidebar` / `Show sidebar`
  title, static accessible name `Sidebar`); Collapse and Expand are one-shot actions with no pressed
  state. `setSidebarHidden(hidden)` repaints the toggle after the host flips the page state.
- The Sidebar toggle is the only visibility control. Showing the sidebar restores its previous tab;
  there is no duplicate toolbar Details action because the sidebar tab strip already owns that
  navigation.
- Diff strip: `#diff-view-all` / `#diff-view-diff` and `#diff-mode-semantic` / `#diff-mode-strict`
  are two-button view groups. The left order is view group, divider, `#diff-context`, divider, mode
  group, divider, `#diff-prev`, `#diff-next`, divider, `#diff-merge`, `#diff-swap`, divider,
  `#diff-collapse-all`, `#diff-expand-all`. `#diff-match-status` and Search are on the right.
  `#diff-swap` is not centred; it follows Merge in the left group. `aria-pressed` reflects the active
  view, match mode, swap and context state; the buttons do not own the state. Collapse/Expand are
  ordinary action buttons and do not use `aria-pressed`.
- Every main button has an 18px inline SVG, an `aria-label`, and a `.lbl` underneath. Labels hide
  at <=1040px while the accessible name remains; at <=720px the icon buttons compact further. The
  Document strip uses the same treatment and shares the diff strip's 54px track.
- `setMatchMode(semantic, pending)` paints both mode buttons, sets `aria-busy` on the target and writes
  `Switching to Semantic/Strict…` into `#diff-match-status` while pending. The pending state is
  cleared by the page when the document or a `matchModeState` acknowledgement arrives.
- `setChangeSummary(summary)` stores the compact change count; while no mode switch is pending,
  `#diff-match-status` shows it. `setContext(active)` paints the standalone Context toggle and keeps
  it unpressed while `Show all` makes it inert. `#diff-match-status` is the only summary slot; there
  is no count control or filter in the left group.
- `mount()` is idempotent and binds each present control exactly once. A missing control is skipped.

## Validation & Error Matrix

| Condition | Behaviour |
|---|---|
| A button is missing from the shell | Its binding is skipped; the rest of the strip still mounts. |
| `mount()` is called twice | Second call is a no-op; no duplicate listeners. |
| A callback is absent | The click is handled but reports nothing. |
| `setViewMode` is called | The view `aria-pressed` values and the Context disabled state change. |
| `setSwapped` is called | Only `aria-pressed` changes on the swap button. |
| `setMatchMode` is called | Both mode buttons paint; the target carries `aria-busy` while pending. |
| `setContext` is called | Only the Context `aria-pressed` changes. |

## Tests Required

`src/test/webview/components/toolbar.test.ts`: order, classes, aria-labels, no inline styles, 10 diff
buttons, 4 dividers, the Collapse/Expand callbacks, the three Document action buttons and the sidebar
toggle's pressed/title state. `src/test/webview/page/uxDocumentInteractions.test.ts` covers the
hide/show round trip, reload persistence and the restored previous tab.

## Anti-patterns

- Toolbar owning search or diff state.
- Duplicate button styles.
