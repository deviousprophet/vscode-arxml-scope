/**
 * Toolbar component: the editor and diff control strips.
 *
 * Owns the markup, the shared width/order rules, the button classes and the
 * click wiring. It holds no document, selection or search state: every action
 * is reported through a callback the composition root provides.
 */
import './toolbar.css';

export interface EditorToolbarCallbacks {
	onCollapseAll?(): void;
	onExpandAll?(): void;
	onToggleSidebar?(): void;
}

/**
 * Editor strip: Collapse, Expand, then the dirty status in its own slot, the
 * flexible gap and the sidebar toggle. The status follows the actions so a
 * draft appearing never moves them; only the free space shrinks.
 */
export function renderEditorToolbarHtml(): string {
	return `<div class="toolbar">
<button id="collapse-all" class="tool diff-tool" type="button" title="Collapse every container" aria-label="Collapse every container">${ICON_COLLAPSE_ALL}<span class="lbl">Collapse</span></button>
<button id="expand-all" class="tool diff-tool" type="button" title="Expand every container" aria-label="Expand every container">${ICON_EXPAND_ALL}<span class="lbl">Expand</span></button>
<span id="editor-dirty-status" class="editor-dirty-status" role="status" aria-live="polite" hidden></span>
<span class="grow"></span>
<button id="toggle-sidebar" class="tool diff-tool tool-quiet" type="button" aria-pressed="true" title="Hide sidebar" aria-label="Sidebar">${ICON_SIDEBAR}<span class="lbl">Sidebar</span></button>
</div>`;
}

/** The one compact save signal the toolbar paints for a blocked local draft. */
export interface DirtyBlock {
	text: string;
	title: string;
	severity: 'error' | 'warning';
}

export class EditorToolbar {
	private callbacks: EditorToolbarCallbacks;
	private block: DirtyBlock | undefined;
	private progressText: string | undefined;
	mounted: boolean;

	constructor(callbacks: EditorToolbarCallbacks = {}) {
		this.callbacks = callbacks;
		this.mounted = false;
	}

	mount(): void {
		if (this.mounted) {
			return;
		}
		this.mounted = true;
		this.bind('collapse-all', () => this.callbacks.onCollapseAll && this.callbacks.onCollapseAll());
		this.bind('expand-all', () => this.callbacks.onExpandAll && this.callbacks.onExpandAll());
		this.bind('toggle-sidebar', () => this.callbacks.onToggleSidebar && this.callbacks.onToggleSidebar());
	}

	/** Paint the stateful sidebar toggle: pressed means the sidebar is visible. */
	setSidebarHidden(hidden: boolean): void {
		const button = document.getElementById('toggle-sidebar');
		if (!button) {
			return;
		}
		button.setAttribute('aria-pressed', hidden ? 'false' : 'true');
		button.title = hidden ? 'Show sidebar' : 'Hide sidebar';
	}

	/**
	 * Show a blocked/stale marker. The native TextDocument dirty dot is the only
	 * unsaved-changes indicator; this slot reports states it cannot express.
	 */
	setStatus(block?: DirtyBlock): void {
		this.block = block;
		this.renderStatus();
	}

	/** Show non-blocking parsing progress in the status slot until a block or ready wins. */
	setProgress(text?: string): void {
		this.progressText = text !== undefined && text.length > 0 ? text : undefined;
		this.renderStatus();
	}

	private renderStatus(): void {
		const status = document.getElementById('editor-dirty-status');
		if (!status) {
			return;
		}
		const next: StatusMarker =
			this.block !== undefined
				? statusFor(this.block)
				: this.progressText === undefined
					? statusFor(undefined)
					: { text: this.progressText, title: this.progressText, hidden: false };
		writeHidden(status, next.hidden);
		writeText(status, next.text);
		writeTitle(status, next.title);
		status.classList.toggle('invalid', next.severity === 'error');
		status.classList.toggle('warning', next.severity === 'warning');
	}

	private bind(id: string, action: () => void): void {
		const button = document.getElementById(id);
		if (button) {
			button.addEventListener('click', action);
		}
	}
}

interface StatusMarker {
	text: string;
	title: string;
	hidden: boolean;
	severity?: 'error' | 'warning';
}

function statusFor(block?: DirtyBlock): StatusMarker {
	if (block !== undefined) {
		return { text: block.text, title: block.title, hidden: false, severity: block.severity };
	}
	return { text: '', title: '', hidden: true };
}

function writeHidden(status: HTMLElement, hidden: boolean): void {
	if (status.hidden !== hidden) {
		status.hidden = hidden;
	}
}

function writeText(status: HTMLElement, text: string): void {
	if (status.textContent !== text) {
		status.textContent = text;
	}
}

function writeTitle(status: HTMLElement, title: string): void {
	if (status.title !== title) {
		status.title = title;
	}
}

export interface DiffToolbarCallbacks {
	onViewAll?(): void;
	onViewDiff?(): void;
	onPrev?(): void;
	onNext?(): void;
	onCollapseAll?(): void;
	onExpandAll?(): void;
	onSwap?(): void;
	onMergeMode?(): void;
	onMatchMode?(semantic: boolean): void;
	onContext?(active: boolean): void;
}

/** Diff strip: left view groups, centred navigation, right status + Search. */
/** One 18px inline icon for the icon-over-label diff toolbar. */
function diffIcon(paths: string): string {
	return `<svg viewBox="0 0 16 16" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
}

const ICON_SHOW_ALL = diffIcon('<path d="M2 3.5h12M2 8h12M2 12.5h12"/>');
const ICON_SHOW_DIFF = diffIcon(
	'<rect x="2" y="2.5" width="5" height="11" rx="0.5"/><rect x="9" y="2.5" width="5" height="11" rx="0.5"/><path d="M7 5h2M7 8h2M7 11h2"/>'
);
const ICON_SEMANTIC = diffIcon(
	'<circle cx="4" cy="3.5" r="1.5"/><circle cx="4" cy="12.5" r="1.5"/><circle cx="12" cy="5.5" r="1.5"/><path d="M4 5v6M4 8h4a4 4 0 0 0 4-4"/>'
);
const ICON_STRICT = diffIcon('<path d="M3 5.5h10M3 10.5h10"/>');
const ICON_PREV = diffIcon('<path d="M8 12V4M4 8l4-4 4 4"/>');
const ICON_NEXT = diffIcon('<path d="M8 4v8M4 8l4 4 4-4"/>');
const ICON_COLLAPSE_ALL = diffIcon('<path d="M4 2.25l4 4 4-4M4 13.75l4-4 4 4"/>');
const ICON_EXPAND_ALL = diffIcon('<path d="M4 6.25 8 2.25l4 4M4 9.75l4 4 4-4"/>');
const ICON_MERGE = diffIcon(
	'<path d="M2.5 4.5h4l4 3.5h3M2.5 11.5h4l4-3.5"/><path d="m11 2.5 2.5 2L11 6.5M11 9.5l2.5 2L11 13.5"/>'
);
const ICON_SWAP = diffIcon(
	'<path d="M3 5h9m0 0-2.5-2.5M12 5 9.5 7.5M13 11H4m0 0 2.5-2.5M4 11l2.5 2.5"/>'
);
const ICON_CONTEXT = diffIcon(
	'<path d="M2 3.5h12M2 12.5h12M5 8h2M9 8h2"/><path d="M6.5 6.8l1.5 1.4 1.5-1.4"/>'
);
const ICON_SIDEBAR = diffIcon('<rect x="2" y="2.5" width="12" height="11" rx="1"/><path d="M10 2.5v11"/>');

export function renderDiffToolbarHtml(): string {
	return `<div class="toolbar">
<div class="toolbar-left">
<div class="view-switch" role="group" aria-label="Diff view">
<button id="diff-view-all" class="tool diff-tool tool-secondary" type="button" aria-pressed="true" aria-label="Show every row" title="Show every row">${ICON_SHOW_ALL}<span class="lbl">Show all</span></button>
<button id="diff-view-diff" class="tool diff-tool tool-secondary" type="button" aria-pressed="false" aria-label="Show differences only" title="Show only differences and their context">${ICON_SHOW_DIFF}<span class="lbl">Show diff</span></button>
</div>
<span class="toolbar-divider" role="presentation" aria-hidden="true"></span>
<button id="diff-context" class="tool diff-tool" type="button" aria-pressed="true" aria-label="Show 5 lines of context" title="Show 5 unchanged lines above and below each difference">${ICON_CONTEXT}<span class="lbl">Context</span></button>
<span class="toolbar-divider" role="presentation" aria-hidden="true"></span>
<div class="view-switch" role="group" aria-label="Diff matching">
<button id="diff-mode-semantic" class="tool diff-tool" type="button" aria-pressed="true" aria-label="Semantic matching" title="Semantic matching pairs renamed containers">${ICON_SEMANTIC}<span class="lbl">Semantic</span></button>
<button id="diff-mode-strict" class="tool diff-tool" type="button" aria-pressed="false" aria-label="Strict matching" title="Strict matching reproduces the previous diff">${ICON_STRICT}<span class="lbl">Strict</span></button>
</div>
<span class="toolbar-divider" role="presentation" aria-hidden="true"></span>
<button id="diff-prev" class="tool diff-tool tool-secondary" type="button" title="Previous difference (Shift+F7)" aria-label="Previous difference">${ICON_PREV}<span class="lbl">Prev diff</span></button>
<button id="diff-next" class="tool diff-tool tool-secondary" type="button" title="Next difference (F7)" aria-label="Next difference">${ICON_NEXT}<span class="lbl">Next diff</span></button>
<span class="toolbar-divider" role="presentation" aria-hidden="true"></span>
<button id="diff-merge" class="tool diff-tool" type="button" aria-pressed="false" aria-label="Merge mode" title="Copy rows between the panes">${ICON_MERGE}<span class="lbl">Merge</span></button>
<button id="diff-swap" class="tool diff-tool" type="button" title="Swap the displayed sides" aria-label="Swap sides" aria-pressed="false">${ICON_SWAP}<span class="lbl">Swap sides</span></button>
<span class="toolbar-divider" role="presentation" aria-hidden="true"></span>
<button id="diff-collapse-all" class="tool diff-tool tool-secondary" type="button" title="Collapse every container" aria-label="Collapse every container">${ICON_COLLAPSE_ALL}<span class="lbl">Collapse</span></button>
<button id="diff-expand-all" class="tool diff-tool tool-secondary" type="button" title="Expand every container" aria-label="Expand every container">${ICON_EXPAND_ALL}<span class="lbl">Expand</span></button>
</div>
<div class="toolbar-right">
<span id="diff-match-status" class="match-status" role="status" aria-live="polite"></span>
</div>
</div>`;
}

function setPressed(id: string, pressed: boolean): void {
	const button = document.getElementById(id);
	if (button) {
		button.setAttribute('aria-pressed', pressed ? 'true' : 'false');
	}
}

/**
 * Context only applies to Show diff. When it cannot act it is disabled *and*
 * unpressed, so an inert control never reads as switched on.
 */
function applyContextState(context: HTMLElement, changesOnly: boolean, active: boolean): void {
	setDisabled(context, !changesOnly);
	context.setAttribute('aria-pressed', pressedValue(changesOnly, active));
	context.title = changesOnly
		? 'Show 5 unchanged lines above and below each difference'
		: 'Context applies to Show diff';
	context.setAttribute('aria-label', changesOnly ? 'Show 5 lines of context' : 'Context applies to Show diff');
}

/** Pressed only where Context can act: an inert control never reads as switched on. */
function pressedValue(changesOnly: boolean, active: boolean): string {
	return changesOnly && active ? 'true' : 'false';
}

function setDisabled(element: HTMLElement, disabled: boolean): void {
	if (disabled) {
		element.setAttribute('disabled', '');
		return;
	}
	element.removeAttribute('disabled');
}

function setMatchButton(id: string, active: boolean, pending: boolean): void {
	const button = document.getElementById(id);
	if (!button) {
		return;
	}
	button.setAttribute('aria-pressed', active ? 'true' : 'false');
	button.setAttribute('aria-busy', pendingValue(active, pending));
}

function pendingValue(active: boolean, pending: boolean): string {
	return pending && active ? 'true' : 'false';
}

function matchStatusText(semantic: boolean, pending: boolean, summary: string): string {
	if (pending) {
		return `Switching to ${semantic ? 'Semantic' : 'Strict'}…`;
	}
	return summary;
}

export class DiffToolbar {
	private callbacks: DiffToolbarCallbacks;
	mounted: boolean;
	/** The page's Context preference, kept while it is unavailable in Show all. */
	private contextActive = true;
	private changesOnly = false;
	private semantic = true;
	private pending = false;
	/** The compact change count shown in the status slot while nothing is pending. */
	private summary = '';

	constructor(callbacks: DiffToolbarCallbacks = {}) {
		this.callbacks = callbacks;
		this.mounted = false;
	}

	mount(): void {
		if (this.mounted) {
			return;
		}
		this.mounted = true;
		this.bind('diff-view-all', () => this.callbacks.onViewAll && this.callbacks.onViewAll());
		this.bind('diff-view-diff', () => this.callbacks.onViewDiff && this.callbacks.onViewDiff());
		this.bind('diff-prev', () => this.callbacks.onPrev && this.callbacks.onPrev());
		this.bind('diff-next', () => this.callbacks.onNext && this.callbacks.onNext());
		this.bind('diff-collapse-all', () => this.callbacks.onCollapseAll && this.callbacks.onCollapseAll());
		this.bind('diff-expand-all', () => this.callbacks.onExpandAll && this.callbacks.onExpandAll());
		this.bind('diff-swap', () => this.callbacks.onSwap && this.callbacks.onSwap());
		this.bind('diff-merge', () => this.callbacks.onMergeMode && this.callbacks.onMergeMode());
		this.bind('diff-mode-semantic', () => this.callbacks.onMatchMode && this.callbacks.onMatchMode(true));
		this.bind('diff-mode-strict', () => this.callbacks.onMatchMode && this.callbacks.onMatchMode(false));
		this.bind('diff-context', () => {
			if (!this.callbacks.onContext) {
				return;
			}
			const button = document.getElementById('diff-context');
			if (!button || button.hasAttribute('disabled')) {
				return;
			}
			this.callbacks.onContext(button.getAttribute('aria-pressed') !== 'true');
		});
	}

	setViewMode(changesOnly: boolean): void {
		this.changesOnly = changesOnly;
		setPressed('diff-view-all', !changesOnly);
		setPressed('diff-view-diff', changesOnly);
		const context = document.getElementById('diff-context');
		if (context) {
			applyContextState(context, changesOnly, this.contextActive);
		}
	}

	setSwapped(swapped: boolean): void {
		const swap = document.getElementById('diff-swap');
		if (swap) {
			swap.setAttribute('aria-pressed', swapped ? 'true' : 'false');
		}
	}

	/** Merge mode is a toolbar action now, not a title-strip toggle. */
	setMergeMode(enabled: boolean): void {
		setPressed('diff-merge', enabled);
	}

	setMatchMode(semantic: boolean, pending = false): void {
		this.semantic = semantic;
		this.pending = pending;
		setMatchButton('diff-mode-semantic', semantic, pending);
		setMatchButton('diff-mode-strict', !semantic, pending);
		this.writeStatus();
	}

	/** The open comparison's change count, kept in the existing status live region. */
	setChangeSummary(summary: string): void {
		this.summary = summary;
		this.writeStatus();
	}

	setContext(active: boolean): void {
		this.contextActive = active;
		const button = document.getElementById('diff-context');
		if (button) {
			applyContextState(button, this.changesOnly, active);
		}
	}

	private writeStatus(): void {
		const status = document.getElementById('diff-match-status');
		if (status) {
			status.textContent = matchStatusText(this.semantic, this.pending, this.summary);
		}
	}

	private bind(id: string, action: () => void): void {
		const button = document.getElementById(id);
		if (button) {
			button.addEventListener('click', action);
		}
	}
}
