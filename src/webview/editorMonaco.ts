/**
 * The Monaco ECUC editor page.
 *
 * The host owns scanning, ordering and every write. This page serializes the
 * row store into the synthetic ECUC document, mounts the real VS Code editor on
 * it, and keeps the toolbar, Details/Conditions sidebar and find widget around
 * the editor surface.
 */
import './styles/tokens.css';
import './styles/base.css';
import './monaco/monaco.css';
import { parameterFormats, type EcucRow, type RowCondition } from '../core/ecuc/renderRows';
import { lastShortName } from '../core/ecuc/model';
import type {
	EditorDocumentHeader,
	EditorProviderToWebview,
	EditorRowPatch,
	MonacoSettings
} from '../webviewProtocol';
import type { FindMatch, FindOptions, FindResult } from '../core/searchModel';
import {
	buildSyntheticDocument,
	createSyntheticDocumentBuilder,
	displayForRaw,
	escapeNewlines,
	searchRangeOnLine,
	spanTextForRaw,
	syntheticRowLine,
	type FoldingRange,
	type SyntheticDocument,
	type SyntheticDocumentBuilder,
	type SyntheticDocumentIncrement,
	type SyntheticLine,
	type FieldSpan,
	selectionInsideField
} from './monaco/synthetic';
import {
	compareEditFlushOrder,
	draftKey,
	remapDraftMap,
	remapDraftNodeId,
	remapNodeId,
	resolveRenameIntents,
	type EditField,
	type RenameIntent,
	type RenameResolution
} from '../core/ecuc/editOrder';
import { appendModelLines, patchModelText } from './monaco/modelText';
import { StreamRowsScheduler } from './streamRows';
import { shouldUseLocalRedo, shouldUseLocalUndo } from './monaco/draftUndo';
import { fieldTextFromWholeLine } from '../core/ecuc/lineEdit';
import { localValueError } from '../core/ecuc/valueValidation';
import { createEditorHistory, historyRowId, type EditorHistoryEntry } from './editorHistory';
import { createEcucEditor, defineEcucTheme, ensureMonacoEnvironment, monaco, setModelFolding } from './monaco/setup';
import { installFindBridge, startFindController, type MonacoFindMatch } from './monaco/findBridge';
import { FindRequestLifecycle } from './monaco/findRequestLifecycle';
import { EditorToolbar, type DirtyBlock } from './components/toolbar/toolbar';
import {
	getSidebarState,
	mountSidebarShell,
	setSidebarHidden,
	setSidebarPersistence,
	setSidebarState,
	showSidebarSection,
	showSidebarTab,
	type SidebarUiState
} from './components/sidebar/sidebar';
import { refusalShownInDetails } from './components/sidebar/detailsPanel/detailsPanel';
import type { InspectorFields } from './components/sidebar/detailsPanel/detailsPanel';
import {
	beginDetailsEdit,
	detailsContainerFields,
	detailsEditorHostBase,
	detailsValueInput,
	handleDetailsEditorMessage,
	resetDetailsEditorState,
	setDetailsEditorHost,
	syncDetailsField
} from './components/detailsEditor/detailsEditor';
import { createInspectorRows } from './components/detailsEditor/inspectorRows';
import {
	applyDisabledCount,
	ensureDiscoveredConditionRows,
	mountConditionsPanel,
	renderConditionEntries,
	setConditionRows,
	setConditionsCallback,
	setConditionsErrorReporter,
	setConditionsStatus
} from './components/sidebar/conditionsPanel/conditionsPanel';
import { installConsoleErrors } from './render/pageError';
import { postToHost, readPageState, resetVsCodeApi, writePageState } from './vscodeApi';
import { RowBatchStore } from './rowBatches';

let rows: EcucRow[] = [];
let rowById = new Map<string, EcucRow>();
let rowIndexById = new Map<string, number>();
let header: EditorDocumentHeader | undefined;
let documentModel: SyntheticDocument = buildSyntheticDocument([]);
let editor: monaco.editor.IStandaloneCodeEditor | undefined;
let model: monaco.editor.ITextModel | undefined;
let editorToolbar: EditorToolbar | undefined;
let selectedId: string | undefined;
let subtreeIds = new Set<string>();
interface NativeFindState {
	isRevealed: boolean;
	isReplaceRevealed: boolean;
	searchString: string;
	replaceString: string;
	preserveCase: boolean;
	isRegex: boolean;
	wholeWord: boolean;
	matchCase: boolean;
	matchesPosition: number;
	matchesCount: number;
}
interface NativeFindController {
	getState?(): NativeFindState;
	start?(opts: unknown, state?: unknown): Promise<void>;
	replace?(): boolean;
	replaceAll?(): boolean;
}
interface ReplaceTarget {
	rowId: string;
	field: 'label' | 'value' | 'meta';
	start: number;
	end: number;
}
type EditorMessage<T extends EditorProviderToWebview['type']> = Extract<EditorProviderToWebview, { type: T }>;
const nativeFind = new FindRequestLifecycle<MonacoFindMatch>({
	toMatches: nativeFindMatches,
	post: (requestId, query, options) => postToHost({ type: 'find', requestId, query, options }),
	refresh: refreshNativeFind,
	reportError: (message) => setDetailsStatus({ message, kind: 'warn' }),
	reportHint: () => setDetailsStatus({ message: 'Still searching...' }),
	currentRevision: () => hostRevision
});
let nativeReplaceRequestId = 0;
let applyingModel = false;
/** True while a host document/patch is replacing the model and the selection. */
let restoringView = false;
interface QueuedEdit {
	type: 'edit';
	editId: number;
	nodeId: string;
	field?: EditField;
	/** The host value, after any display-to-raw conversion. */
	value: string;
	/** The text the synthetic field span holds: the value, newlines escaped. */
	display: string;
	/** The accepted raw value this edit started from, used by the local journal. */
	before?: string;
}
let pendingEdits = new Map<string, QueuedEdit>();
let inflightEdits = new Map<number, QueuedEdit>();
/** Delay before a valid keystroke is written to the host document. */
const WRITE_THROUGH_DELAY_MS = 120;
let writeThroughTimer: ReturnType<typeof setTimeout> | undefined;

/** Editor-originated prefix of the document history; the document stays authoritative. */
const editorHistory = createEditorHistory();
/** Expected content pushes from our own edits/history steps, oldest first. */
let expectedPushes: Array<'edit' | 'history'> = [];
/** Values previewed by an optimistic undo/redo until the host result lands. */
let optimisticValues = new Map<string, string>();
/** A host undo/redo command is draining; only one runs at a time. */
let hostStepInFlight = false;
let hostStepQueue: Array<'undo' | 'redo'> = [];
let hostStepTimer: ReturnType<typeof setTimeout> | undefined;
/** Edit ids the user undid while they were still in flight; undo them after the ack. */
const undoWhenSettled = new Set<number>();
/**
 * Short-name writes whose new path id the row store has not shown yet. The
 * host may answer `editResult` before its re-scan, so this outlives the
 * in-flight entry; `applyRows` resolves it against the next row store.
 */
let renameIntents = new Map<number, RenameIntent>();
/** old id -> new id proved by the rebuild in progress; consumed by that rebuild. */
let resolvedRenames = new Map<string, string>();
/**
 * True after a local undo until a new edit or host refresh. Undoing a draft all
 * the way back to the accepted value drops the pending entry, but redo must
 * still be able to restore the draft from Monaco's model stack.
 */
let localUndoActive = false;
let editSequence = 0;
let hostRevision = 0;
/**
 * Header, selection and the push's edit/history expectation. The rows
 * themselves live in `rowBatches`, which understands revisions and gaps.
 */
interface PendingRows {
	selectedId?: string;
	header?: EditorDocumentHeader;
	expected: 'edit' | 'history' | undefined;
}
let pendingRows: PendingRows | undefined;
const rowBatches = new RowBatchStore();
/** Incremental document builder for the rows of the open stream. */
let rowStreamBuilder: SyntheticDocumentBuilder | undefined;
const STREAM_SLICE_ROWS = 2000;
const STREAM_REFRESH_DELAY_MS = 120;
let streamRefreshTimer: ReturnType<typeof setTimeout> | undefined;
let streamFoldingTimer: ReturnType<typeof setTimeout> | undefined;
let streamFoldingLastAt = 0;
let streamProgressText: string | undefined;
let streamProgressReady = false;
const STREAM_EDIT_PAUSE_MS = 150;
let lastUserEditAt = Number.NEGATIVE_INFINITY;
const streamScheduler = new StreamRowsScheduler({
	apply: applyStreamRows,
	shouldPause: () => localEditPending() || Date.now() - lastUserEditAt < STREAM_EDIT_PAUSE_MS,
	schedule: scheduleStreamSlice,
	maxRowsPerSlice: STREAM_SLICE_ROWS
});

function scheduleStreamSlice(callback: () => void, delayMs: number): () => void {
	if (
		delayMs === 0 &&
		typeof requestAnimationFrame === 'function' &&
		typeof cancelAnimationFrame === 'function'
	) {
		const handle = requestAnimationFrame(() => callback());
		return () => cancelAnimationFrame(handle);
	}
	const handle = setTimeout(callback, delayMs);
	return () => clearTimeout(handle);
}
/** Row ids a merge copy wrote into this document and the user has not saved. */
let copiedIds = new Set<string>();
/** True once the host proves it speaks the revisioned edit protocol. */
let hostAcks = false;
const flushRequests = new Set<number>();
interface InvalidEdit {
	nodeId: string;
	field: EditField;
	message: string;
	display: string;
	editId: number;
}
let invalidEdits = new Map<string, InvalidEdit>();
/** Drafts whose row is gone. Keyed like `invalidEdits`; cleared on discard/recovery. */
let staleDrafts = new Map<string, StaleDraft>();
interface StaleDraft {
	nodeId: string;
	field: EditField;
	display: string;
}
let saveRequested = false;
let errorStrip: HTMLElement | null = null;
let staleBanner: HTMLElement | null = null;
let decorationIds: string[] = [];
let detailsBody: HTMLElement | null = null;
let detailsStatus: HTMLElement | null = null;
let reportError: (text: string) => void = function () {};
let mounted = false;
const pendingMessages: EditorProviderToWebview[] = [];

const inspectorRows = createInspectorRows({
	body: function () {
		return detailsBody;
	},
	emptyHint: 'Use the arrow keys to move through the document.',
	containerFields: function (row, data) {
		return detailsContainerFields(row, data, {
			shortName: localValueFor(row.id, 'shortName'),
			definitionRef: localValueFor(row.id, 'definitionRef')
		});
	},
	valueInput: function (row, data) {
		return detailsValueInput(row, data, localValueFor(row.id, 'value'));
	},
	valueDraft: function (row) {
		return localValueFor(row.id, 'value');
	},
	valueFormats: function (row, data) {
		const draft = localValueFor(row.id, 'value');
		return draft === undefined ? data.formats : parameterFormats(draft, data.type);
	}
});

if (typeof window !== 'undefined') {
	window.addEventListener('message', function (event) {
		const message = event.data as EditorProviderToWebview;
		if (!mounted) {
			pendingMessages.push(message);
			return;
		}
		handleMessage(message);
	});
}

function indexRows(): void {
	rowById = new Map();
	rowIndexById = new Map();
	for (let at = 0; at < rows.length; at += 1) {
		rowById.set(rows[at].id, rows[at]);
		rowIndexById.set(rows[at].id, at);
	}
}

function subtreeRowIdsOf(id: string | undefined): Set<string> {
	if (id === undefined) {
		return new Set();
	}
	const at = rowIndexById.get(id);
	const row = rowById.get(id);
	if (at === undefined || row === undefined) {
		return new Set();
	}
	return rowIdsInRange(at, row.subtreeSize);
}

function rowIdsInRange(at: number, size: number): Set<string> {
	const out = new Set<string>();
	for (let index = at; index <= at + size && index < rows.length; index += 1) {
		out.add(rows[index].id);
	}
	return out;
}

function selectedRow(): EcucRow | undefined {
	return selectedId === undefined ? undefined : rowById.get(selectedId);
}

function lineOf(rowId: string | undefined): number | undefined {
	return rowId === undefined ? undefined : documentModel.rowLine.get(rowId);
}

function rowIdAtLine(line: number): string | undefined {
	return documentModel.lines[line - 1]?.rowId;
}

function setDetailsStatus(message: { message?: string; kind?: string }): void {
	if (!detailsStatus) {
		return;
	}
	detailsStatus.textContent = message.message || '';
	if (message.kind) {
		detailsStatus.dataset.kind = message.kind;
	} else {
		delete detailsStatus.dataset.kind;
	}
}

interface DetailsFocusAnchor {
	rowId: string;
	field: string;
	start?: number;
	end?: number;
}

/**
 * The Details caret a rebuild could not restore because the row id was waiting
 * for the host's rename pair. The next rebuild that proves a rename consumes it.
 */
let pendingRenameFocus: DetailsFocusAnchor | undefined;

function detailsControl(rowId: string, field: string): HTMLInputElement | HTMLSelectElement | null {
	return detailControls().find(isDetailsControlFor(rowId, field)) ?? null;
}

function detailControls(): Array<HTMLInputElement | HTMLSelectElement> {
	const controls = detailsBody?.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-field]') ?? [];
	return Array.from(controls);
}

function isDetailsControlFor(
	rowId: string,
	field: string
): (control: HTMLInputElement | HTMLSelectElement) => boolean {
	return function (control) {
		return control.dataset.nodeId === rowId && control.dataset.field === field;
	};
}

/** Remember the focused Details control so a rebuild does not drop the caret. */
function captureDetailsFocus(): DetailsFocusAnchor | undefined {
	const active = activeDetailsElement();
	return active === undefined ? undefined : detailsFocusAnchor(active);
}

function activeDetailsElement(): HTMLElement | undefined {
	const active = document.activeElement;
	// Only a control inside the Details body counts; focus in the tree, search or
	// editor must not be moved by an inspector rebuild.
	if (!detailsContainsFocus(active)) {
		return undefined;
	}
	return active instanceof HTMLElement ? active : undefined;
}

function detailsContainsFocus(active: Element | null): boolean {
	return detailsBody !== null && active !== null && detailsBody.contains(active);
}

function detailsFocusAnchor(active: HTMLElement): DetailsFocusAnchor | undefined {
	const rowId = active.dataset.nodeId;
	const field = active.dataset.field;
	if (rowId === undefined || field === undefined) {
		return undefined;
	}
	return { rowId, field, ...detailsCaret(active) };
}

function detailsCaret(active: HTMLElement): { start?: number; end?: number } {
	const control = textControl(active);
	return anchorCaret(caretEdge(control, 'selectionStart'), caretEdge(control, 'selectionEnd'));
}

function textControl(active: HTMLElement): HTMLInputElement | HTMLTextAreaElement | undefined {
	return active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement ? active : undefined;
}

function caretEdge(
	control: HTMLInputElement | HTMLTextAreaElement | undefined,
	edge: 'selectionStart' | 'selectionEnd'
): number | undefined {
	return control === undefined ? undefined : control[edge] ?? undefined;
}

function anchorCaret(start: number | undefined, end: number | undefined): { start?: number; end?: number } {
	return {
		...(start === undefined ? {} : { start }),
		...(end === undefined ? {} : { end })
	};
}

/** True while a short-name write whose path id will change is unresolved. */
function renameInFlight(): boolean {
	if (renameIntents.size > 0) {
		return true;
	}
	for (const edit of inflightEdits.values()) {
		if (edit.field === 'shortName') {
			return true;
		}
	}
	return false;
}

/**
 * Restore focus/caret after a rebuild. A short-name rename changes the path-based
 * row id, so the host pair proved by this rebuild moves the caret to the new id.
 * A deleted row has no mapping and does not steal focus. Returns true when a
 * control took focus.
 */
function restoreDetailsFocus(anchor: DetailsFocusAnchor | undefined): boolean {
	if (anchor === undefined || detailsBody === null) {
		return false;
	}
	const control = findDetailsControl(anchor);
	if (control === null) {
		return false;
	}
	control.focus();
	selectAnchorRange(control, anchor);
	return true;
}

function findDetailsControl(anchor: DetailsFocusAnchor): HTMLInputElement | HTMLSelectElement | null {
	const direct = detailsControl(anchor.rowId, anchor.field);
	if (direct !== null || resolvedRenames.size === 0) {
		return direct;
	}
	return remappedDetailsControl(anchor);
}

function remappedDetailsControl(anchor: DetailsFocusAnchor): HTMLInputElement | HTMLSelectElement | null {
	for (const [oldId, newId] of resolvedRenames) {
		const mapped = remapNodeId(anchor.rowId, oldId, newId);
		if (mapped === undefined) {
			continue;
		}
		const control = detailsControl(mapped, anchor.field);
		if (control !== null) {
			return control;
		}
	}
	return null;
}

function selectAnchorRange(control: HTMLInputElement | HTMLSelectElement, anchor: DetailsFocusAnchor): void {
	if (!('setSelectionRange' in control)) {
		return;
	}
	if (anchor.start === undefined) {
		return;
	}
	const max = control.value.length;
	control.setSelectionRange(Math.min(anchor.start, max), Math.min(anchor.end ?? anchor.start, max));
}

/** Re-seed every invalid draft's text and inline error after the panel is rebuilt. */
function syncInvalidDetails(): void {
	for (const invalid of invalidEdits.values()) {
		syncDetailsField(invalid.nodeId, invalid.field, invalid.display, invalid.message);
	}
}

function updateInspector(): void {
	if (!detailsBody) {
		return;
	}
	const focus = captureInspectorFocus();
	detailsBody.textContent = '';
	const stale = staleSelection();
	if (stale !== undefined) {
		renderStaleDetails(stale);
		return;
	}
	renderRowDetails(focus);
}

function renderRowDetails(focus: DetailsFocusAnchor | undefined): void {
	const row = selectedRow();
	if (row === undefined) {
		inspectorRows.renderEmpty();
		deferRenameFocus(focus);
		return;
	}
	inspectorRows.renderSelected(row);
	syncInvalidDetails();
	if (!restoreDetailsFocus(focus)) {
		deferRenameFocus(focus);
	}
}

/** Details for a dead node: no editable control can ever reach a write. */
function renderStaleDetails(stale: StaleDraft): void {
	if (detailsBody === null) {
		return;
	}
	const panel = document.createElement('div');
	panel.className = 'inspector-stale';
	panel.setAttribute('data-node-id', stale.nodeId);
	panel.appendChild(elementWithText('div', 'inspector-stale-heading', '⚠ Blocked draft'));
	panel.appendChild(
		elementWithText(
			'div',
			'inspector-stale-note',
			'This row is no longer in the file. Editing is disabled until the draft is discarded or the row returns.'
		)
	);
	const row = document.createElement('div');
	row.className = 'inspector-row';
	row.appendChild(elementWithText('span', 'inspector-key', staleFieldLabel(stale.field)));
	row.appendChild(elementWithText('div', 'inspector-code inspector-stale-value', stale.display));
	panel.appendChild(row);
	detailsBody.appendChild(panel);
}

function staleFieldLabel(field: EditField): string {
	if (field === 'shortName') {
		return 'Short name';
	}
	if (field === 'definitionRef') {
		return 'Definition';
	}
	return 'Value';
}

function elementWithText(tag: string, className: string, text: string): HTMLElement {
	const element = document.createElement(tag);
	element.className = className;
	element.textContent = text;
	return element;
}

function captureInspectorFocus(): DetailsFocusAnchor | undefined {
	const active = captureDetailsFocus();
	// A rebuild that proves a rename may restore a caret captured before the host's
	// pair arrived; any other rebuild drops it rather than stealing focus later.
	const focus = active ?? (resolvedRenames.size > 0 ? pendingRenameFocus : undefined);
	pendingRenameFocus = undefined;
	return focus;
}

function deferRenameFocus(focus: DetailsFocusAnchor | undefined): void {
	if (focus !== undefined && renameIntents.size > 0) {
		// The row id is waiting for the rename acknowledgement; the rebuild that
		// consumes the host pair will move this caret to the new id.
		pendingRenameFocus = focus;
	}
}

function applyDecorations(): void {
	if (editor === undefined) {
		return;
	}
	decorationIds = editor.deltaDecorations(decorationIds, buildDecorations());
}

function buildDecorations(): monaco.editor.IModelDeltaDecoration[] {
	const decorations: monaco.editor.IModelDeltaDecoration[] = [];
	appendSubtreeDecorations(decorations);
	appendDisabledDecorations(decorations);
	appendEditableDecorations(decorations);
	appendCopiedDecorations(decorations);
	return decorations;
}

/** Hoverable hint on the selected row's editable spans, before the user types. */
function appendEditableDecorations(decorations: monaco.editor.IModelDeltaDecoration[]): void {
	const selected = selectedLineText();
	if (selected === undefined) {
		return;
	}
	for (const span of selected.lineText.fieldSpans) {
		if (span.endColumn <= span.startColumn) {
			continue;
		}
		decorations.push({
			range: new monaco.Range(selected.line, span.startColumn, selected.line, span.endColumn),
			options: {
				inlineClassName: 'arxml-editable',
				hoverMessage: { value: editableHint(span.field) }
			}
		});
	}
}

function selectedLineText(): { line: number; lineText: SyntheticLine } | undefined {
	if (selectedId === undefined) {
		return undefined;
	}
	const line = lineOf(selectedId);
	const lineText = syntheticLineAt(line);
	if (line === undefined || lineText === undefined) {
		return undefined;
	}
	return { line, lineText };
}

function editableHint(field: EditField): string {
	switch (field) {
		case 'shortName':
			return 'Editable short name';
		case 'definitionRef':
			return 'Editable definition reference';
		default:
			return 'Editable value';
	}
}

/** Copied rows carry a modified-line margin marker until the document is saved. */
function appendCopiedDecorations(decorations: monaco.editor.IModelDeltaDecoration[]): void {
	for (const id of copiedIds) {
		const line = lineOf(id);
		if (line === undefined) {
			continue;
		}
		decorations.push({
			range: new monaco.Range(line, 1, line, 1),
			options: {
				isWholeLine: true,
				className: 'arxml-copied-line-bg',
				linesDecorationsClassName: 'arxml-copied-line',
				zIndex: 1
			}
		});
	}
}

function appendSubtreeDecorations(decorations: monaco.editor.IModelDeltaDecoration[]): void {
	for (const line of documentModel.lines) {
		if (!subtreeLine(line)) {
			continue;
		}
		decorations.push(wholeLineStyle(line.line, lineClassName(line)));
	}
}

function subtreeLine(line: SyntheticLine): boolean {
	return line.rowId !== undefined && subtreeIds.has(line.rowId);
}

function lineClassName(line: SyntheticLine): string {
	const structural = line.kind === 'brace' || line.kind === 'annotation';
	return line.rowId === selectedId && !structural ? 'arxml-selected' : 'arxml-subtree';
}

function appendDisabledDecorations(decorations: monaco.editor.IModelDeltaDecoration[]): void {
	for (const row of rows) {
		const decoration = row.disabled ? disabledLineDecoration(lineOf(row.id)) : undefined;
		if (decoration !== undefined) {
			decorations.push(decoration);
		}
	}
}

function wholeLineDecoration(
	line: number | undefined,
	className: string,
	zIndex = 1
): monaco.editor.IModelDeltaDecoration | undefined {
	if (line === undefined) {
		return undefined;
	}
	return wholeLineStyle(line, className, zIndex);
}

function wholeLineStyle(line: number, className: string, zIndex = 1): monaco.editor.IModelDeltaDecoration {
	return {
		range: new monaco.Range(line, 1, line, 1),
		options: { isWholeLine: true, className, zIndex }
	};
}

/**
 * Dim the row's text, not the empty whole-line overlay. Monaco renders a
 * `className` whole-line decoration on a `.cdr` sibling under `.view-overlays`,
 * so styling that element has no visible effect. `inlineClassName` lands on the
 * line's text spans, which is where the disabled opacity belongs.
 */
function disabledLineDecoration(line: number | undefined): monaco.editor.IModelDeltaDecoration | undefined {
	if (line === undefined) {
		return undefined;
	}
	const endColumn = Math.max(1, editor?.getModel()?.getLineMaxColumn(line) ?? 1);
	return {
		range: new monaco.Range(line, 1, line, endColumn),
		options: { inlineClassName: 'arxml-disabled', zIndex: 2 }
	};
}

function setSelection(id: string | undefined, reveal = false): void {
	selectedId = id;
	subtreeIds = subtreeRowIdsOf(id);
	updateInspector();
	applyDecorations();
	if (reveal) {
		revealRow(id);
	}
}

interface CursorAnchor {
	rowId?: string;
	line: number;
	column: number;
	/** The active end of a non-empty selection; equal to the cursor when collapsed. */
	selectionEndRowId?: string;
	selectionEndLine: number;
	selectionEndColumn: number;
	scrollTop: number;
	scrollLeft: number;
}

/** Capture the text cursor by row id so model rebuilds cannot send it to line 1. */
function captureCursor(): CursorAnchor {
	const position = editor?.getPosition();
	if (editor === undefined || position === undefined || position === null) {
		return emptyCursorAnchor();
	}
	const selection = editor.getSelection();
	const start = selectionStartPoint(selection, position);
	const end = selectionEndPoint(selection, position);
	return {
		rowId: rowIdAtLine(start.line),
		line: start.line,
		column: start.column,
		selectionEndRowId: rowIdAtLine(end.line),
		selectionEndLine: end.line,
		selectionEndColumn: end.column,
		scrollTop: editor.getScrollTop(),
		scrollLeft: editor.getScrollLeft()
	};
}

function emptyCursorAnchor(): CursorAnchor {
	return { line: 1, column: 1, selectionEndLine: 1, selectionEndColumn: 1, scrollTop: 0, scrollLeft: 0 };
}

function selectionStartPoint(
	selection: monaco.Selection | null,
	position: monaco.Position
): { line: number; column: number } {
	return {
		line: pickNumber(selection?.selectionStartLineNumber, position.lineNumber),
		column: pickNumber(selection?.selectionStartColumn, position.column)
	};
}

function selectionEndPoint(
	selection: monaco.Selection | null,
	position: monaco.Position
): { line: number; column: number } {
	return {
		line: pickNumber(selection?.positionLineNumber, position.lineNumber),
		column: pickNumber(selection?.positionColumn, position.column)
	};
}

function pickNumber(value: number | null | undefined, fallback: number): number {
	return value ?? fallback;
}

function stringOrUndefined(value: unknown): string | undefined {
	return typeof value === 'string' ? value : undefined;
}

function restoreCursor(anchor: CursorAnchor): void {
	if (editor === undefined || model === undefined) {
		return;
	}
	const line = anchorLine(anchor.rowId, anchor.line);
	if (line === undefined) {
		return;
	}
	const endLine = resolvedEndLine(anchor);
	const safeLine = Math.min(line, model.getLineCount());
	const safeEndLine = Math.min(endLine, model.getLineCount());
	editor.setSelection(
		new monaco.Selection(
			safeLine,
			clampColumn(safeLine, anchor.column),
			safeEndLine,
			clampColumn(safeEndLine, anchor.selectionEndColumn)
		)
	);
	editor.setScrollTop(anchor.scrollTop);
	editor.setScrollLeft(anchor.scrollLeft);
	updateInputGate();
}

const READ_ONLY_MESSAGE = 'Read-only text — edit only values and short names.';
let inputReadOnly: boolean | undefined;

/**
 * Make the editor read-only unless every selection sits inside an editable field.
 * Blocking before Monaco mutates is what stops a rejected keystroke from walking the
 * caret into a neighbouring field.
 */
function updateInputGate(): void {
	if (editor === undefined) {
		return;
	}
	const readOnly = !allSelectionsEditable(editor.getSelections() ?? []);
	if (readOnly === inputReadOnly) {
		return;
	}
	inputReadOnly = readOnly;
	editor.updateOptions({
		readOnly,
		readOnlyMessage: { value: READ_ONLY_MESSAGE }
	});
}

function allSelectionsEditable(selections: readonly monaco.Selection[]): boolean {
	return (
		selections.length > 0 &&
		selections.every((selection) =>
			selectionInsideField(syntheticLineAt(selection.startLineNumber), selection)
		)
	);
}

function anchorLine(rowId: string | undefined, fallback: number): number | undefined {
	return rowId === undefined ? fallback : documentModel.rowLine.get(rowId);
}

function resolvedEndLine(anchor: CursorAnchor): number {
	return anchorLine(anchor.selectionEndRowId, anchor.selectionEndLine) ?? anchor.selectionEndLine;
}

function clampColumn(line: number, column: number): number {
	return Math.min(column, model?.getLineMaxColumn(line) ?? column);
}

function localEditPending(): boolean {
	return pendingEdits.size > 0 || inflightEdits.size > 0;
}

function hasPendingEdits(): boolean {
	return localEditPending();
}

function localDraftExists(): boolean {
	return pendingEdits.size > 0 || inflightEdits.size > 0 || invalidEdits.size > 0;
}

function updateDirtyStatus(): void {
	const stale = firstStaleDraft();
	if (stale !== undefined) {
		editorToolbar?.setStatus({
			text: 'Save blocked — row removed',
			title: 'This row is no longer in the file. Discard the draft or reload the document.',
			severity: 'warning'
		});
		return;
	}
	const first = firstInvalidEdit();
	editorToolbar?.setStatus(invalidBlock(first));
}

function invalidBlock(invalid: InvalidEdit | undefined): DirtyBlock | undefined {
	if (invalid === undefined) {
		return undefined;
	}
	return {
		text: `${invalidHeadline(invalid)} — not saved`,
		title: invalid.message,
		severity: 'error'
	};
}

function invalidHeadline(invalid: InvalidEdit): string {
	if (invalid.field === 'shortName') {
		return 'Short name refused';
	}
	if (invalid.field === 'definitionRef') {
		return 'Definition refused';
	}
	return 'Invalid value';
}

function maybeRequestSave(): void {
	if (!saveRequested || hasBlockingLocalEdits()) {
		return;
	}
	saveRequested = false;
	postToHost({ type: 'save' });
}

function hasBlockingLocalEdits(): boolean {
	return invalidEdits.size > 0 || localEditPending() || pendingHistoryWork();
}

function requestSave(): void {
	localUndoActive = false;
	flushScheduledWriteThrough();
	if (invalidEdits.size > 0) {
		saveRequested = false;
		const first = invalidEdits.values().next().value as InvalidEdit;
		setSelection(first.nodeId);
		revealRow(first.nodeId, true);
		updateErrorState();
		return;
	}
	saveRequested = true;
	// A draft whose row is gone cannot be written; the save stops here instead of
	// posting `save` over work the host never received.
	if (flushEdits()) {
		saveRequested = false;
		updateDirtyStatus();
		return;
	}
	maybeRequestSave();
}

function markerForInvalid(invalid: InvalidEdit): monaco.editor.IMarkerData | undefined {
	const line = documentModel.rowLine.get(invalid.nodeId);
	const lineText = syntheticLineAt(line);
	if (line === undefined || lineText === undefined) {
		return undefined;
	}
	const span = fieldSpanAt(lineText, invalid.field);
	return {
		severity: monaco.MarkerSeverity.Error,
		message: invalid.message,
		startLineNumber: line,
		startColumn: spanStartColumn(span),
		endLineNumber: line,
		endColumn: spanEndColumn(span, lineText)
	};
}

function syntheticLineAt(line: number | undefined): SyntheticLine | undefined {
	return line === undefined ? undefined : documentModel.lines[line - 1];
}

function fieldSpanAt(lineText: SyntheticLine, field: EditField): FieldSpan | undefined {
	return lineText.fieldSpans.find((candidate) => candidate.field === field);
}

function spanStartColumn(span: FieldSpan | undefined): number {
	return span?.startColumn ?? 1;
}

function spanEndColumn(span: FieldSpan | undefined, lineText: SyntheticLine): number {
	return span?.endColumn ?? Math.max(lineText.text.length + 1, 2);
}

function updateErrorState(): void {
	const first = firstInvalidEdit();
	renderErrorStrip(first);
	applyErrorMarkers();
	updateDirtyStatus();
	renderStaleBanner();
}

function firstInvalidEdit(): InvalidEdit | undefined {
	return invalidEdits.values().next().value as InvalidEdit | undefined;
}

function firstStaleDraft(): StaleDraft | undefined {
	return staleDrafts.values().next().value as StaleDraft | undefined;
}

/**
 * Record that a draft's row vanished. The draft and its text stay (the row may
 * come back), but editing is blocked and the recovery actions appear.
 */
function markStaleDraft(nodeId: string, field: EditField, display: string): void {
	const key = draftKey(nodeId, field);
	if (staleDrafts.has(key)) {
		return;
	}
	staleDrafts.set(key, { nodeId, field, display });
	saveRequested = false;
	selectedId = nodeId;
	subtreeIds = subtreeRowIdsOf(nodeId);
	updateErrorState();
	updateInspector();
	applyDecorations();
}

/** Mark every queued/invalid draft whose row the latest rebuild removed. */
function markMissingDraftsStale(): void {
	for (const edit of pendingEdits.values()) {
		markStaleIfMissing(edit.nodeId, edit.field ?? 'value', edit.display);
	}
	for (const invalid of invalidEdits.values()) {
		markStaleIfMissing(invalid.nodeId, invalid.field, invalid.display);
	}
}

function markStaleIfMissing(nodeId: string, field: EditField, display: string): void {
	if (!rowById.has(nodeId)) {
		markStaleDraft(nodeId, field, display);
	}
}

/** Drop stale marks whose row returned; the draft is editable and flushable again. */
function recoverReturnedStaleDrafts(): void {
	let changed = false;
	for (const [key, stale] of Array.from(staleDrafts)) {
		if (rowById.has(stale.nodeId)) {
			staleDrafts.delete(key);
			changed = true;
		}
	}
	if (changed) {
		renderStaleBanner();
		updateDirtyStatus();
	}
}

function renderStaleBanner(): void {
	if (staleBanner === null) {
		return;
	}
	staleBanner.hidden = firstStaleDraft() === undefined;
}

/** Drop every blocked draft and restore the host rows, keeping other drafts. */
function discardStaleDrafts(): void {
	dropAllStaleDrafts();
	staleDrafts.clear();
	saveRequested = false;
	clearDeadSelection();
	subtreeIds = subtreeRowIdsOf(selectedId);
	documentModel = buildSyntheticDocument(rows, header);
	overlayLocalEdits(documentModel);
	rebuildModel();
	updateInspector();
	applyDecorations();
	updateErrorState();
	updateDirtyStatus();
}

/** Drops every stale draft, returning the nodes they belonged to. */
function dropAllStaleDrafts(): Set<string> {
	const staleNodes = new Set<string>();
	for (const [key, stale] of Array.from(staleDrafts)) {
		staleNodes.add(stale.nodeId);
		dropDraft(key);
	}
	return staleNodes;
}

function clearDeadSelection(): void {
	if (selectedId !== undefined && !rowById.has(selectedId)) {
		selectedId = undefined;
	}
}

function dropDraft(key: string): void {
	pendingEdits.delete(key);
	invalidEdits.delete(key);
	deleteMatching(inflightEdits, (edit) => draftKey(edit.nodeId, edit.field) === key);
	deleteMatching(renameIntents, (intent) => draftKey(intent.nodeId, 'shortName') === key);
}

/** Deletes the entries a predicate accepts, over a snapshot so deletion is safe. */
function deleteMatching<K, T>(edits: Map<K, T>, matches: (edit: T) => boolean): void {
	for (const [editId, edit] of Array.from(edits)) {
		if (matches(edit)) {
			edits.delete(editId);
		}
	}
}


/**
 * Ask the host for the current rows. The draft is intentionally kept: if the row
 * came back it becomes editable and flushable again; otherwise it stays blocked.
 */
function reloadRows(): void {
	postToHost({ type: 'reload' });
}

/** The stale draft whose node is selected, if any: its Details controls are blocked. */
function staleSelection(): StaleDraft | undefined {
	return selectedId === undefined ? undefined : staleForNode(selectedId);
}

function staleForNode(nodeId: string): StaleDraft | undefined {
	for (const stale of staleDrafts.values()) {
		if (stale.nodeId === nodeId) {
			return stale;
		}
	}
	return undefined;
}

/** True when the Details panel can show this field's refusal beside the control. */
function detailsShowsInvalid(invalid: InvalidEdit): boolean {
	return detailsShowsField(invalid.nodeId);
}

function detailsShowsField(nodeId: string): boolean {
	const state = getSidebarState();
	return !state.hidden && state.tab === 'details' && selectedId === nodeId;
}

function renderErrorStrip(first: InvalidEdit | undefined): void {
	if (errorStrip === null) {
		return;
	}
	// The field's own surface owns the refusal while Details is visible; the top
	// strip is the fallback for a hidden Details tab, never a second copy.
	const visible = errorStripVisible(first);
	errorStrip.hidden = !visible;
	errorStrip.textContent = errorStripText(first, visible);
}

function errorStripVisible(first: InvalidEdit | undefined): boolean {
	return first !== undefined && !detailsShowsInvalid(first);
}

function errorStripText(first: InvalidEdit | undefined, visible: boolean): string {
	return visible && first !== undefined ? `${invalidHeadline(first)} — ${first.message}` : '';
}

function applyErrorMarkers(): void {
	if (model === undefined) {
		return;
	}
	monaco.editor.setModelMarkers(model, 'arxml-ecuc', errorMarkers());
}

function errorMarkers(): monaco.editor.IMarkerData[] {
	return Array.from(invalidEdits.values())
		.map(markerForInvalid)
		.filter(isMarker);
}

function isMarker(marker: monaco.editor.IMarkerData | undefined): marker is monaco.editor.IMarkerData {
	return marker !== undefined;
}

function replaceSyntheticLine(
	line: number,
	row: EcucRow,
	field: EditField,
	raw: string,
	display: string
): void {
	if (model === undefined) {
		return;
	}
	const built = buildFieldLine(row, field, raw, display);
	documentModel.lines[line - 1] = syntheticLineOf(line, row, built);
	syncDocumentText();
	if (model.getLineContent(line) === built.text) {
		// Direct typing already produced the rendered line. Re-pushing it would add
		// a second undo entry and can interrupt an IME composition; only the span
		// metadata needs the new value.
		return;
	}
	pushLineText(line, built.text);
}

/**
 * The line a row renders with one field replaced by the local draft. The patched
 * row is the one but last source of the line; the host row stays untouched until
 * its re-scan accepts the draft.
 */
function buildFieldLine(
	row: EcucRow,
	field: EditField,
	raw: string,
	display: string
): ReturnType<typeof syntheticRowLine> {
	return syntheticRowLine({
		...row,
		...(field === 'value' ? { value: raw, shownValue: display } : {}),
		...(field === 'shortName' ? { shortName: raw } : {}),
		// A container's line label is its definition-ref tail, so a Details edit
		// must repaint it now instead of waiting for the host's re-scan.
		...(field === 'definitionRef' ? { definitionRef: raw, label: lastShortName(raw) } : {})
	});
}

function syntheticLineOf(
	line: number,
	row: EcucRow,
	built: ReturnType<typeof syntheticRowLine>
): SyntheticLine {
	return {
		line,
		rowId: row.id,
		kind: row.kind,
		text: built.text,
		fieldSpans: built.fieldSpans,
		searchSpans: built.searchSpans
	};
}

function syncDocumentText(): void {
	documentModel.text = documentModel.lines.map((candidate) => candidate.text).join('\n');
}

function pushLineText(line: number, text: string, restoreAt?: monaco.IPosition): void {
	const anchor = restoreAt === undefined ? captureCursor() : undefined;
	pushModelLine(line, text);
	if (restoreAt === undefined) {
		restoreCursor(anchor ?? emptyCursorAnchor());
		return;
	}
	restoreCaretAt(line, restoreAt);
}

function restoreCaretAt(line: number, at: monaco.IPosition): void {
	const column = Math.min(at.column, model?.getLineMaxColumn(line) ?? at.column);
	editor?.setPosition({ lineNumber: line, column });
	updateInputGate();
}

function pushModelLine(line: number, text: string): void {
	if (model === undefined) {
		return;
	}
	applyingModel = true;
	model.pushEditOperations(
		[],
		[{ range: new monaco.Range(line, 1, line, model.getLineMaxColumn(line)), text }],
		function () {
			return null;
		}
	);
	applyingModel = false;
}

/** The host-accepted raw value for one field, matching the edit payload's `value`. */
function acceptedFieldValue(row: EcucRow, field: EditField): string | undefined {
	if (field === 'value') {
		return row.value;
	}
	return field === 'shortName' ? row.shortName : row.definitionRef;
}

/** The newest pending/in-flight edit for one field key, or undefined. */
function newestLocalEdit(key: string): QueuedEdit | undefined {
	let newest = pendingEdits.get(key);
	for (const edit of inflightEdits.values()) {
		if (isNewerForKey(edit, key, newest)) {
			newest = edit;
		}
	}
	return newest;
}

function isNewerForKey(edit: QueuedEdit, key: string, newest: QueuedEdit | undefined): boolean {
	return draftKey(edit.nodeId, edit.field) === key && (newest === undefined || edit.editId > newest.editId);
}

function inflightFor(key: string): QueuedEdit | undefined {
	for (const edit of inflightEdits.values()) {
		if (draftKey(edit.nodeId, edit.field) === key) {
			return edit;
		}
	}
	return undefined;
}

/**
 * True when the requested value needs no host write: it is already the queued
 * value, or it is the accepted value and no acknowledgement can overwrite it.
 * The host refuses an unchanged value, so sending one would mark an untouched
 * field invalid and block Ctrl+S.
 */
function isRedundantEdit(key: string, value: string, accepted: string | undefined): boolean {
	const newest = newestLocalEdit(key);
	if (queuedValueMatches(newest, value)) {
		return true;
	}
	if (value !== accepted || inflightFor(key) !== undefined) {
		return false;
	}
	// The host already holds this value, so drop a queued revert instead of
	// writing it and dirtying the document for nothing.
	pendingEdits.delete(key);
	return true;
}

function queuedValueMatches(newest: QueuedEdit | undefined, value: string): boolean {
	return newest !== undefined && newest.value === value;
}

/** The single mutation path for a live field value from Monaco or Details. */
function applyLocalField(
	nodeId: string,
	field: EditField,
	raw: string
): void {
	localUndoActive = false;
	const row = rowById.get(nodeId);
	const line = documentModel.rowLine.get(nodeId);
	if (row === undefined || line === undefined) {
		return;
	}
	updateFieldDraft(nodeId, field, raw, row, line);
}

function updateFieldDraft(
	nodeId: string,
	field: EditField,
	raw: string,
	row: EcucRow,
	line: number
): void {
	lastUserEditAt = Date.now();
	const key = draftKey(nodeId, field);
	staleDrafts.delete(key);
	const error = localValueError(row, field, raw);
	const display = displayForRaw(row, field, raw);
	const spanText = spanTextForRaw(row, field, raw);
	replaceSyntheticLine(line, row, field, raw, display);
	syncDetailsField(nodeId, field, spanText, error);
	if (error !== undefined) {
		// The invalid text stays visible, but it never enters the host document.
		storeInvalidDraft(key, nodeId, field, error, spanText);
	} else {
		invalidEdits.delete(key);
		queueValidDraft(key, nodeId, field, raw, spanText, row);
	}
	if (field === 'value' && selectedId === nodeId) {
		inspectorRows.updateValueFormats(row);
	}
}

function storeInvalidDraft(
	key: string,
	nodeId: string,
	field: EditField,
	error: string,
	spanText: string
): void {
	pendingEdits.delete(key);
	invalidEdits.set(key, { nodeId, field, message: error, display: spanText, editId: (editSequence += 1) });
	updateErrorState();
}

function queueValidDraft(
	key: string,
	nodeId: string,
	field: EditField,
	raw: string,
	spanText: string,
	row: EcucRow
): void {
	if (isRedundantEdit(key, raw, acceptedFieldValue(row, field))) {
		updateErrorState();
		return;
	}
	const before = draftBaseValue(key, row, field);
	optimisticValues.delete(key);
	queueEdit({ nodeId, field, value: raw, display: spanText, before });
	updateErrorState();
}

function draftBaseValue(key: string, row: EcucRow, field: EditField): string {
	return optimisticValues.get(key) ?? acceptedOrLocal(key, row, field);
}

function acceptedOrLocal(key: string, row: EcucRow, field: EditField): string {
	return newestLocalEdit(key)?.value ?? acceptedFieldValue(row, field) ?? '';
}

/** The text a Details control shows: optimistic value, invalid draft, then the newest raw value. */
function localValueFor(nodeId: string, field: EditField): string | undefined {
	const key = draftKey(nodeId, field);
	const optimistic = optimisticValues.get(key);
	if (optimistic !== undefined) {
		return optimistic;
	}
	const invalid = invalidEdits.get(key);
	if (invalid !== undefined) {
		return invalid.display;
	}
	return newestLocalEdit(key)?.value;
}

function maybeAcknowledgeFlush(): void {
	if (flushBlocked()) {
		return;
	}
	for (const requestId of flushRequests) {
		postToHost({ type: 'flushed', requestId });
	}
	flushRequests.clear();
}

function flushBlocked(): boolean {
	return pendingEdits.size > 0 || inflightEdits.size > 0 || pendingHistoryWork() || flushRequests.size === 0;
}

function clearPendingEdits(): void {
	pendingEdits.clear();
	inflightEdits.clear();
	renameIntents.clear();
	resolvedRenames.clear();
	pendingRenameFocus = undefined;
	localUndoActive = false;
	staleDrafts.clear();
	renderStaleBanner();
	updateDirtyStatus();
	maybeAcknowledgeFlush();
}

/** Drop local no-ops so Ctrl+S never sends a value the host already holds. */
function pruneRedundantPending(): void {
	for (const [key, edit] of Array.from(pendingEdits)) {
		if (isRedundantPending(key, edit)) {
			pendingEdits.delete(key);
		}
	}
	updateDirtyStatus();
}

function isRedundantPending(key: string, edit: QueuedEdit): boolean {
	const row = rowById.get(edit.nodeId);
	if (row === undefined || inflightFor(key) !== undefined) {
		return false;
	}
	const field = edit.field ?? 'value';
	return edit.value === acceptedFieldValue(row, field);
}

/**
 * Send every local draft: values first, then short names deepest container first.
 *
 * Returns true when a draft had to be left behind because its row is no longer in
 * the latest row store. Such a draft stays queued (the row may come back, and its
 * text must not be lost) but a save must not proceed over it.
 */
function flushEdits(): boolean {
	pruneRedundantPending();
	if (renameInFlight()) {
		// The re-scan that follows a rename re-keys the rows. Sending a draft under
		// the pre-rename id would earn a refusal, so it waits for that document (or
		// for the edit result) and is flushed under the host-provided id afterwards.
		updateDirtyStatus();
		maybeAcknowledgeFlush();
		return false;
	}
	const stale = flushPendingEdits();
	if (stale) {
		// A stale draft makes any outstanding host flush unsatisfiable; that save
		// times out and the host writes the document as it stands. Drop the request
		// so it cannot act as a standing commit trigger for drafts queued later.
		flushRequests.clear();
	}
	updateDirtyStatus();
	maybeAcknowledgeFlush();
	return stale;
}

function flushPendingEdits(): boolean {
	let stale = false;
	for (const [key, edit] of pendingFlushOrder()) {
		stale = flushOneEdit(key, edit) || stale;
	}
	return stale;
}

function flushOneEdit(key: string, edit: QueuedEdit): boolean {
	const row = rowById.get(edit.nodeId);
	if (row === undefined) {
		// A previous re-scan removed the row; sending it would only earn a refusal.
		// Keep the draft and mark it blocked, so the page can explain the save and
		// offer discard/reload instead of dead-ending.
		markStaleDraft(edit.nodeId, edit.field ?? 'value', edit.display);
		return true;
	}
	// One edit per field may be in flight. A newer value waits for its ack so
	// a refusal cannot be confused with the value that superseded it.
	if (inflightFor(key) === undefined) {
		sendPendingEdit(key, edit);
	}
	return false;
}

function sendPendingEdit(key: string, edit: QueuedEdit): void {
	pendingEdits.delete(key);
	inflightEdits.set(edit.editId, edit);
	if (edit.field === 'shortName') {
		// The re-scan may arrive before or after `editResult`; keep this intent
		// until the host pair proves the renamed container, so a draft cannot be
		// addressed at the dead id in between.
		renameIntents.set(edit.editId, { editId: edit.editId, nodeId: edit.nodeId, shortName: edit.value });
	}
	hostAcks = true;
	expectedPushes.push('edit');
	postToHost({
		type: 'edit',
		editId: edit.editId,
		nodeId: edit.nodeId,
		field: edit.field,
		value: edit.value,
		baseRevision: hostRevision
	});
}

function pendingFlushOrder(): Array<[string, QueuedEdit]> {
	return Array.from(pendingEdits.entries()).sort((left, right) =>
		compareEditFlushOrder(left[1], right[1], levelOfRow)
	);
}

function levelOfRow(nodeId: string): number | undefined {
	return rowById.get(nodeId)?.level;
}

function queueEdit(edit: {
	nodeId: string;
	field?: EditField;
	value: string;
	display: string;
	before?: string;
}): void {
	// The local buffer is authoritative for the keystroke. A newer keystroke
	// replaces it; a short idle pause writes the valid draft to the host so the
	// TextDocument is the only dirty owner. Ctrl+S flushes without waiting.
	undoWhenSettled.clear();
	const next: QueuedEdit = {
		type: 'edit',
		editId: (editSequence += 1),
		nodeId: edit.nodeId,
		field: edit.field,
		value: edit.value,
		display: edit.display,
		before: edit.before
	};
	pendingEdits.set(draftKey(next.nodeId, next.field), next);
	scheduleWriteThrough();
	updateDirtyStatus();
}

function scheduleWriteThrough(): void {
	if (writeThroughTimer !== undefined) {
		clearTimeout(writeThroughTimer);
	}
	writeThroughTimer = setTimeout(function () {
		writeThroughTimer = undefined;
		flushEdits();
	}, WRITE_THROUGH_DELAY_MS);
}

/** Write every valid draft now, including one still inside the idle window. */
function flushScheduledWriteThrough(): void {
	if (writeThroughTimer !== undefined) {
		clearTimeout(writeThroughTimer);
		writeThroughTimer = undefined;
	}
	flushEdits();
}

function newestInflightEdit(): QueuedEdit | undefined {
	let newest: QueuedEdit | undefined;
	for (const edit of inflightEdits.values()) {
		if (newest === undefined || edit.editId > newest.editId) {
			newest = edit;
		}
	}
	return newest;
}

function entryFromEdit(edit: QueuedEdit): EditorHistoryEntry | undefined {
	if (edit.before === undefined || edit.before === edit.value) {
		return undefined;
	}
	return { nodeId: edit.nodeId, field: edit.field ?? 'value', before: edit.before, after: edit.value };
}

function recordHistoryEntry(message: EditorMessage<'editResult'>, edit: QueuedEdit): void {
	const entry = entryFromEdit(edit);
	if (entry === undefined) {
		undoWhenSettled.delete(edit.editId);
		return;
	}
	entry.nextNodeId = message.nextNodeId;
	editorHistory.push(entry);
	if (undoWhenSettled.delete(edit.editId)) {
		editorHistory.undo();
		enqueueHostStep('undo');
	}
}

function historyResolveId(id: string): string | undefined {
	const mapped = resolvedRenames.get(id) ?? id;
	return rowById.has(mapped) ? mapped : undefined;
}

/**
 * Repaint one row with a journal value without queueing a host edit. The document
 * remains authoritative; the push that follows replaces this preview.
 */
function previewHistoryValue(entry: EditorHistoryEntry, value: string, direction: 'undo' | 'redo'): boolean {
	const target = historyPreviewTarget(entry, direction);
	if (target === undefined || hasConflictingDraft(target.rowId, entry.field)) {
		return false;
	}
	const { row, rowId, line } = target;
	const display = displayForRaw(row, entry.field, value);
	const spanText = spanTextForRaw(row, entry.field, value);
	replaceSyntheticLine(line, row, entry.field, value, display);
	syncDetailsField(rowId, entry.field, spanText, undefined);
	optimisticValues.set(draftKey(rowId, entry.field), value);
	updatePreviewFormats(entry, row, rowId, value);
	updateErrorState();
	updateDirtyStatus();
	return true;
}

function updatePreviewFormats(entry: EditorHistoryEntry, row: EcucRow, rowId: string, value: string): void {
	if (entry.field !== 'value' || selectedId !== rowId) {
		return;
	}
	inspectorRows.updateValueFormats({ ...row, value });
}

function historyPreviewTarget(
	entry: EditorHistoryEntry,
	direction: 'undo' | 'redo'
): { row: EcucRow; rowId: string; line: number } | undefined {
	const rowId = historyRowId(entry, direction, historyResolveId);
	if (rowId === undefined) {
		return undefined;
	}
	const row = rowById.get(rowId);
	const line = documentModel.rowLine.get(rowId);
	if (row === undefined || line === undefined) {
		return undefined;
	}
	return { row, rowId, line };
}

function hasConflictingDraft(rowId: string, field: EditField): boolean {
	const key = draftKey(rowId, field);
	return pendingEdits.has(key) || invalidEdits.has(key);
}

function undoHistory(): boolean {
	if (shouldUseLocalUndo(pendingEdits.size, invalidEdits.size)) {
		localUndo();
		return true;
	}
	const inflight = undoInflightEdit();
	if (inflight !== undefined) {
		return inflight;
	}
	return undoJournalEntry();
}

function undoInflightEdit(): boolean | undefined {
	const inflight = newestInflightEdit();
	if (inflight === undefined) {
		return undefined;
	}
	const entry = entryFromEdit(inflight);
	if (entry === undefined || !previewHistoryValue(entry, entry.before, 'undo')) {
		return false;
	}
	undoWhenSettled.add(inflight.editId);
	return true;
}

function undoJournalEntry(): boolean {
	const entry = editorHistory.undo();
	if (entry === undefined) {
		return false;
	}
	if (!previewHistoryValue(entry, entry.before, 'undo')) {
		editorHistory.redo();
		return false;
	}
	enqueueHostStep('undo');
	return true;
}

function redoHistory(): boolean {
	if (shouldUseLocalRedo(invalidEdits.size, localUndoActive)) {
		localRedo();
		return true;
	}
	if (undoWhenSettled.size > 0) {
		return false;
	}
	return redoJournalEntry();
}

function redoJournalEntry(): boolean {
	const entry = editorHistory.redo();
	if (entry === undefined) {
		return false;
	}
	if (!previewHistoryValue(entry, entry.after, 'redo')) {
		editorHistory.undo();
		return false;
	}
	enqueueHostStep('redo');
	return true;
}

function pendingHistoryWork(): boolean {
	return hostStepInFlight || hostStepQueue.length > 0;
}

function enqueueHostStep(kind: 'undo' | 'redo'): void {
	hostStepQueue.push(kind);
	pumpHostSteps();
	maybeRequestSave();
}

function pumpHostSteps(): void {
	if (hostStepInFlight) {
		return;
	}
	const kind = hostStepQueue.shift();
	if (kind === undefined) {
		return;
	}
	hostStepInFlight = true;
	expectedPushes.push('history');
	postToHost({ type: kind });
	armHostStepWatchdog();
}

function armHostStepWatchdog(): void {
	if (hostStepTimer !== undefined) {
		clearTimeout(hostStepTimer);
	}
	hostStepTimer = setTimeout(hostStepTimedOut, 2000);
}

function hostStepTimedOut(): void {
	hostStepTimer = undefined;
	hostStepInFlight = false;
	hostStepQueue.length = 0;
	editorHistory.clear();
	optimisticValues.clear();
	postToHost({ type: 'reload' });
	maybeRequestSave();
	maybeAcknowledgeFlush();
}

function finishHostStep(): void {
	if (!hostStepInFlight) {
		return;
	}
	hostStepInFlight = false;
	if (hostStepTimer !== undefined) {
		clearTimeout(hostStepTimer);
		hostStepTimer = undefined;
	}
	pumpHostSteps();
	maybeRequestSave();
	maybeAcknowledgeFlush();
}

function validateHistory(entry: EditorHistoryEntry | undefined): void {
	if (entry === undefined || localEditPending()) {
		return;
	}
	if (!historyMatchesHost(entry, historyRowFor(entry))) {
		editorHistory.clear();
	}
}

function historyMatchesHost(entry: EditorHistoryEntry, row: EcucRow | undefined): boolean {
	return row !== undefined && acceptedFieldValue(row, entry.field) === entry.after;
}

function historyRowFor(entry: EditorHistoryEntry): EcucRow | undefined {
	const rowId = historyRowId(entry, 'undo', historyResolveId);
	return rowId === undefined ? undefined : rowById.get(rowId);
}

function hasNewerLocalEdit(edit: QueuedEdit): boolean {
	const key = draftKey(edit.nodeId, edit.field);
	return hasNewerPending(key, edit.editId) || hasNewerInflight(key, edit.editId) || hasNewerInvalid(key, edit.editId);
}

function hasNewerPending(key: string, editId: number): boolean {
	return Array.from(pendingEdits.values()).some((candidate) => isNewerFor(candidate, key, editId));
}

function hasNewerInflight(key: string, editId: number): boolean {
	return Array.from(inflightEdits.values()).some((candidate) => isNewerFor(candidate, key, editId));
}

function isNewerFor(candidate: QueuedEdit, key: string, editId: number): boolean {
	return draftKey(candidate.nodeId, candidate.field) === key && candidate.editId > editId;
}

function hasNewerInvalid(key: string, editId: number): boolean {
	return (invalidEdits.get(key)?.editId ?? 0) > editId;
}

/** Put the host-accepted row text back after a refusal with no newer local edit. */
function handleEditResult(message: EditorMessage<'editResult'>): void {
	if (!isEditResultMessage(message)) {
		return;
	}
	const edit = inflightEdits.get(message.editId);
	if (edit === undefined) {
		return;
	}
	inflightEdits.delete(message.editId);
	settleRenameIntent(message, stringOrUndefined(message.nextNodeId));
	hostAcks = true;
	hostRevision = Math.max(hostRevision, message.revision);
	const superseded = hasNewerLocalEdit(edit);
	recordEditOutcome(message, edit, superseded);
	updateDirtyStatus();
	followUpAfterResult(message, superseded);
	maybeRequestSave();
}

function isEditResultMessage(message: EditorMessage<'editResult'>): boolean {
	return (
		typeof message.editId === 'number' &&
		typeof message.revision === 'number' &&
		typeof message.ok === 'boolean'
	);
}

function settleRenameIntent(message: EditorMessage<'editResult'>, nextNodeId: string | undefined): void {
	if (!message.ok) {
		// The rename never happened, so its intent is not waiting for a re-scan.
		// The pre-rename draft stays under its old id and remains editable.
		renameIntents.delete(message.editId);
		return;
	}
	const intent = renameIntents.get(message.editId);
	if (intent === undefined) {
		return;
	}
	if (nextNodeId === undefined) {
		forgetRenameIntent(message.editId);
		return;
	}
	confirmRenameIntent(message.editId, intent, nextNodeId);
}

function forgetRenameIntent(editId: number): void {
	// A host that predates the pair cannot prove the new id. Drop the intent so a
	// flush is not deferred forever; its drafts are then reported stale instead of
	// being sent to an id the page no longer knows.
	renameIntents.delete(editId);
	remapDraftsAfterRename();
}

function confirmRenameIntent(editId: number, intent: RenameIntent, nextNodeId: string): void {
	// The host owns the id grammar: record its pair so the next row store can
	// prove the rename even when it arrived before this acknowledgement.
	renameIntents.set(editId, { ...intent, nextNodeId });
	remapDraftsAfterRename();
	if (resolvedRenames.size > 0) {
		// The re-scan landed before this ack: rebuild from the remapped drafts so
		// the renamed row shows the post-flush keystroke and keeps the Details focus.
		applyRows(rows, header, selectedId);
	}
}

function recordEditOutcome(
	message: EditorMessage<'editResult'>,
	edit: QueuedEdit,
	superseded: boolean
): void {
	if (message.ok) {
		localUndoActive = false;
		clearSettledInvalid(edit);
		recordHistoryEntry(message, edit);
		return;
	}
	const expected = expectedPushes.indexOf('edit');
	if (expected >= 0) {
		expectedPushes.splice(expected, 1);
	}
	undoWhenSettled.delete(edit.editId);
	if (!superseded) {
		recordRefusal(message, edit);
	}
}

function clearSettledInvalid(edit: QueuedEdit): void {
	const key = draftKey(edit.nodeId, edit.field);
	const invalid = invalidEdits.get(key);
	if (invalid === undefined || invalid.editId <= edit.editId) {
		invalidEdits.delete(key);
	}
}

function recordRefusal(message: EditorMessage<'editResult'>, edit: QueuedEdit): void {
	// Keep the refused text visible and marked instead of silently restoring the
	// old value; Ctrl+S stays blocked until the user corrects or reverts it.
	saveRequested = false;
	storeRefusal(message, edit);
	if (isMissingNodeReason(message.reason) && !rowById.has(edit.nodeId)) {
		markStaleDraft(edit.nodeId, edit.field ?? 'value', edit.display);
	}
	updateErrorState();
}

function isMissingNodeReason(reason: string | undefined): boolean {
	return reason !== undefined && /no longer in the file|row (?:was )?removed|stale/i.test(reason);
}

function storeRefusal(message: EditorMessage<'editResult'>, edit: QueuedEdit): void {
	const reason = message.reason ?? 'the edit was refused';
	invalidEdits.set(draftKey(edit.nodeId, edit.field), {
		nodeId: edit.nodeId,
		field: edit.field ?? 'value',
		message: reason,
		display: edit.display,
		editId: edit.editId
	});
	showRefusalStatus(reason, edit);
	syncDetailsField(edit.nodeId, edit.field ?? 'value', edit.display, reason);
}

function showRefusalStatus(reason: string, edit: QueuedEdit): void {
	if (reason === '' || detailsShowsField(edit.nodeId)) {
		return;
	}
	const kind = isMissingNodeReason(reason) ? 'warn' : 'error';
	setDetailsStatus({ message: reason, kind });
}

function followUpAfterResult(message: EditorMessage<'editResult'>, superseded: boolean): void {
	// A refusal ends the save attempt. A superseded refusal does not: the newer
	// draft still has to reach the host under the same Ctrl+S.
	if (!message.ok && !superseded) {
		maybeAcknowledgeFlush();
		return;
	}
	if (hasQueuedFlush()) {
		flushForSave();
		return;
	}
	maybeAcknowledgeFlush();
}

function hasQueuedFlush(): boolean {
	return pendingEdits.size > 0 && (saveRequested || flushRequests.size > 0);
}

function flushForSave(): void {
	if (flushEdits()) {
		saveRequested = false;
		updateDirtyStatus();
	}
}

function revealRow(id: string | undefined, focus = false, column = 1): void {
	const target = revealTarget(id);
	if (target === undefined) {
		return;
	}
	const line = lineOf(target.id);
	if (line === undefined) {
		return;
	}
	target.editor.revealLineInCenter(line);
	target.editor.setPosition({ lineNumber: line, column: Math.min(column, lineMaxColumn(line)) });
	if (focus) {
		target.editor.focus();
	}
}

function revealTarget(
	id: string | undefined
): { id: string; editor: monaco.editor.IStandaloneCodeEditor } | undefined {
	if (editor === undefined || id === undefined) {
		return undefined;
	}
	return { id, editor };
}

function lineMaxColumn(line: number): number {
	return editor?.getModel()?.getLineMaxColumn(line) ?? 1;
}

function latestLocalEdits(): QueuedEdit[] {
	const latest = new Map<string, QueuedEdit>();
	recordInflightEdits(latest);
	recordLatest(pendingEdits.values(), latest);
	recordInvalidEdits(latest);
	return Array.from(latest.values());
}

function recordInflightEdits(latest: Map<string, QueuedEdit>): void {
	for (const edit of inflightEdits.values()) {
		latest.set(draftKey(edit.nodeId, edit.field), edit);
	}
}

function recordLatest(edits: Iterable<QueuedEdit>, latest: Map<string, QueuedEdit>): void {
	for (const edit of edits) {
		const key = draftKey(edit.nodeId, edit.field);
		const current = latest.get(key);
		if (current === undefined || edit.editId > current.editId) {
			latest.set(key, edit);
		}
	}
}

function recordInvalidEdits(latest: Map<string, QueuedEdit>): void {
	for (const [key, invalid] of invalidEdits) {
		latest.set(key, {
			type: 'edit',
			editId: Number.MAX_SAFE_INTEGER,
			nodeId: invalid.nodeId,
			field: invalid.field,
			value: invalid.display,
			display: invalid.display
		});
	}
}

/** Paint an optimistic field value over a line built from host-accepted rows. */
function overlayLocalOnLine(line: SyntheticLine, local: readonly QueuedEdit[] = latestLocalEdits()): void {
	for (const edit of local) {
		if (line.rowId !== edit.nodeId) {
			continue;
		}
		overlayEditOnLine(line, edit);
	}
}

function overlayEditOnLine(line: SyntheticLine, edit: QueuedEdit): void {
	const field = edit.field ?? 'value';
	const span = line.fieldSpans.find((candidate) => candidate.field === field);
	if (span === undefined) {
		return;
	}
	const before = line.text.slice(0, span.startColumn - 1);
	const after = line.text.slice(span.endColumn - 1);
	line.text = before + edit.display + after;
	span.text = edit.display;
	span.endColumn = span.startColumn + edit.display.length;
}

function overlayLocalEditsOnLines(lines: SyntheticLine[]): void {
	const local = latestLocalEdits();
	if (local.length === 0) {
		return;
	}
	const touched = new Set(local.map((edit) => edit.nodeId));
	for (let index = 0; index < lines.length; index += 1) {
		const base = lines[index];
		if (base.rowId === undefined || !touched.has(base.rowId)) {
			continue;
		}
		const line: SyntheticLine = {
			...base,
			fieldSpans: base.fieldSpans.map((span) => ({ ...span })),
			searchSpans: base.searchSpans.map((span) => ({ ...span }))
		};
		overlayLocalOnLine(line, local);
		lines[index] = line;
	}
}

function overlayLocalEdits(doc: SyntheticDocument): void {
	overlayLocalEditsOnLines(doc.lines);
	doc.text = doc.lines.map((line) => line.text).join('\n');
}

/**
 * Apply the rename intents the rebuilt row store proves.
 *
 * A short-name write gets a durable intent when it is flushed, because the host
 * can answer `editResult` before its re-scan. The intent is proved by the host's
 * own pair (`nextNodeId` from `editResult`) together with a row store where the
 * old row is gone and that container exists. Every pending/invalid draft and
 * every in-flight entry's `nodeId` addressed at the old id (or its subtree) moves
 * to the host id, the mapping is exposed for focus/selection, and the resolved
 * intent is cleared. A refused intent is cleared by `handleEditResult`; an intent
 * whose row vanished without the host's row is dropped, which marks its drafts
 * stale by leaving them at the dead id and cancels a pending save.
 */
function remapDraftsAfterRename(): void {
	// Pairs proved earlier in the same turn are kept: an acknowledgement can resolve
	// a rename after its document already rebuilt the rows, and the rebuild that
	// follows that acknowledgement still needs the mapping for caret and selection.
	const plan = resolveRenameIntents(Array.from(renameIntents.values()), rowLookup);
	for (const pair of plan.resolved) {
		applyRenamePair(pair);
	}
	if (plan.dropped.length > 0) {
		// The rename did not land where the host said. Its drafts cannot be addressed
		// anywhere safe, so mark them blocked and stop this save.
		saveRequested = false;
		markMissingDraftsStale();
	}
	renameIntents = new Map();
	for (const intent of plan.kept) {
		renameIntents.set(intent.editId, intent);
	}
}

function rowLookup(id: string): EcucRow | undefined {
	return rowById.get(id);
}

function applyRenamePair(pair: RenameResolution): void {
	remapDraftMap(pendingEdits, pair.oldId, pair.newId);
	remapDraftMap(invalidEdits, pair.oldId, pair.newId);
	remapInflightDrafts(pair);
	resolvedRenames.set(pair.oldId, pair.newId);
}

function remapInflightDrafts(pair: RenameResolution): void {
	for (const [editId, edit] of Array.from(inflightEdits)) {
		const next = remapDraftNodeId(edit, pair.oldId, pair.newId);
		if (next !== undefined) {
			// A refusal that arrives after this rebuild must be recorded at the new
			// id; the Details selection never targets the dead one.
			inflightEdits.set(editId, next);
		}
	}
}


function applyRows(nextRows: EcucRow[], nextHeader?: EditorDocumentHeader, nextSelectedId?: string): void {
	localUndoActive = false;
	restoringView = true;
	try {
		rebuildRows(nextRows, nextHeader, nextSelectedId);
	} finally {
		restoringView = false;
	}
	flushAfterRows();
}

function rebuildRows(
	nextRows: EcucRow[],
	nextHeader?: EditorDocumentHeader,
	nextSelectedId?: string,
	stream?: { builder: SyntheticDocumentBuilder; complete: boolean }
): void {
	const anchor = captureCursor();
	const viewState = currentViewState();
	rows = Array.isArray(nextRows) ? nextRows : [];
	indexRows();
	if (stream === undefined || stream.complete) {
		remapDraftsAfterRename();
		recoverReturnedStaleDrafts();
	}
	if (nextHeader !== undefined) {
		header = nextHeader;
	}
	documentModel = stream === undefined ? buildSyntheticDocument(rows, header) : stream.builder.append(rows, stream.complete);
	overlayLocalEdits(documentModel);
	replaceModelText(viewState);
	if (stream !== undefined && !stream.complete) {
		// The remaining rows are still streaming; keep the host selection even
		// while its row has not arrived in the prefix yet.
		if (nextSelectedId !== undefined) {
			selectedId = nextSelectedId;
		}
	} else {
		applySelection(nextSelectedId);
	}
	refreshRows();
	if (stream === undefined || stream.complete) {
		resolvedRenames = new Map();
	}
	applyDecorations();
	restoreCursor(anchor);
	invalidateNativeFind();
}

function appendLinesToModel(lines: readonly SyntheticLine[]): void {
	if (lines.length === 0 || model === undefined) {
		return;
	}
	applyingModel = true;
	try {
		appendModelLines(
			{
				getLineCount: () => model?.getLineCount() ?? 0,
				getLineMaxColumn: (lineNumber) => model?.getLineMaxColumn(lineNumber) ?? 1,
				insertText: (lineNumber, column, text) => {
					model?.applyEdits([
						{
							range: new monaco.Range(lineNumber, column, lineNumber, column),
							text
						}
					]);
				}
			},
			lines.map((line) => line.text)
		);
	} finally {
		applyingModel = false;
	}
}

function applyIncrementalLines(addedLines: SyntheticLine[]): void {
	if (addedLines.length === 0) {
		return;
	}
	overlayLocalEditsOnLines(addedLines);
	documentModel.lines.push(...addedLines);
	appendLinesToModel(addedLines);
}

function applyStreamFolding(): void {
	if (model === undefined) {
		return;
	}
	documentModel.foldingRanges.sort(
		(left, right) => left.startLine - right.startLine || left.endLine - right.endLine
	);
	setModelFolding(model, documentModel.foldingRanges);
}

function clearStreamRefreshTimer(): void {
	if (streamRefreshTimer !== undefined) {
		clearTimeout(streamRefreshTimer);
		streamRefreshTimer = undefined;
	}
	if (streamFoldingTimer !== undefined) {
		clearTimeout(streamFoldingTimer);
		streamFoldingTimer = undefined;
	}
}

function scheduleStreamFoldingUpdate(): void {
	if (streamFoldingTimer !== undefined) {
		return;
	}
	const delay = Math.max(0, 250 - (Date.now() - streamFoldingLastAt));
	streamFoldingTimer = setTimeout(() => {
		streamFoldingTimer = undefined;
		if (pendingRows === undefined) {
			return;
		}
		streamFoldingLastAt = Date.now();
		applyStreamFolding();
	}, delay);
}

function scheduleStreamRefresh(): void {
	if (streamRefreshTimer !== undefined) {
		clearTimeout(streamRefreshTimer);
	}
	streamRefreshTimer = setTimeout(() => {
		streamRefreshTimer = undefined;
		refreshStreamDeferred();
	}, STREAM_REFRESH_DELAY_MS);
}

function refreshStreamDeferred(): void {
	if (pendingRows === undefined || rowStreamBuilder === undefined) {
		return;
	}
	if (localDraftExists()) {
		scheduleStreamRefresh();
		return;
	}
	refreshRows();
	applyDecorations();
	applyStreamFolding();
	invalidateNativeFind();
}

function refreshStreamSelection(nextRows: readonly EcucRow[]): void {
	if (selectedId === undefined || !nextRows.some((row) => row.id === selectedId)) {
		return;
	}
	subtreeIds = subtreeRowIdsOf(selectedId);
	updateInspector();
	applyDecorations();
}

function applyStreamIncrement(increment: SyntheticDocumentIncrement, complete: boolean): void {
	applyIncrementalLines(increment.addedLines);
	if (increment.addedFoldingRanges.length > 0) {
		documentModel.foldingRanges.push(...increment.addedFoldingRanges);
		if (!complete) {
			scheduleStreamFoldingUpdate();
		}
	}
	if (complete) {
		documentModel.text = documentModel.lines.map((line) => line.text).join('\n');
	}
}

/** Extends the installed document with the next contiguous row prefix. */
function appendRowPrefix(nextRows: EcucRow[], complete: boolean, builder: SyntheticDocumentBuilder): void {
	const offset = rows.length;
	for (let index = 0; index < nextRows.length; index += 1) {
		const row = nextRows[index];
		rows.push(row);
		rowById.set(row.id, row);
		rowIndexById.set(row.id, offset + index);
	}
	if (complete) {
		remapDraftsAfterRename();
		recoverReturnedStaleDrafts();
	}
	const increment = builder.appendIncremental(nextRows, complete);
	if (!increment.appendOnly) {
		documentModel = increment.completeDocument ?? builder.append([], complete);
		overlayLocalEdits(documentModel);
		replaceModelText(currentViewState());
	} else {
		applyStreamIncrement(increment, complete);
	}
	if (complete) {
		followDeadSelection();
		resolvedRenames = new Map();
		return;
	}
	refreshStreamSelection(nextRows);
	scheduleStreamRefresh();
}

function finishStreamRows(pending: PendingRows): void {
	pendingRows = undefined;
	rowStreamBuilder = undefined;
	clearStreamRefreshTimer();
	refreshRows();
	applyDecorations();
	applyStreamFolding();
	invalidateNativeFind();
	validateHistory(editorHistory.entries[editorHistory.cursor - 1]);
	updateErrorState();
	endAuthoritativePush(pending.expected);
	streamProgressText = undefined;
	streamProgressReady = false;
	editorToolbar?.setProgress(undefined);
}

function applyStreamRows(nextRows: EcucRow[], complete: boolean): void {
	const pending = pendingRows;
	if (pending === undefined) {
		return;
	}
	if (rowStreamBuilder === undefined) {
		rowStreamBuilder = createSyntheticDocumentBuilder(pending.header);
		rebuildRows(nextRows, pending.header, pending.selectedId, {
			builder: rowStreamBuilder,
			complete
		});
	} else {
		appendRowPrefix(nextRows, complete, rowStreamBuilder);
	}
	if (complete) {
		finishStreamRows(pending);
	}
}

function currentViewState(): ReturnType<monaco.editor.IStandaloneCodeEditor['saveViewState']> | undefined {
	return editor?.saveViewState();
}

/**
 * Writes the synthetic document with the narrowest line edit instead of
 * `setValue`, which discards every fold region. A save usually changes one row,
 * so patching that row keeps collapsed modules and containers collapsed and
 * their gutter controls in step with the content.
 */
function writeModelText(text: string): void {
	if (model === undefined) {
		return;
	}
	applyingModel = true;
	try {
		patchModelText(
			{
				getValue: () => model?.getValue() ?? '',
				replaceLines: (edit) => {
					model?.applyEdits([
						{
							range: new monaco.Range(edit.startLine, 1, edit.startLine + edit.deleteCount, 1),
							text: edit.text
						}
					]);
				}
			},
			text
		);
	} finally {
		applyingModel = false;
	}
}

function replaceModelText(viewState: ReturnType<monaco.editor.IStandaloneCodeEditor['saveViewState']> | undefined): void {
	if (model === undefined) {
		return;
	}
	// Monaco sticky scroll converts a folding end to `end + 1`; a document that
	// ends on its closing brace would make the outermost scope invalid and
	// drop every sticky candidate. A real editor document ends with a newline.
	writeModelText(`${documentModel.text}\n`);
	if (viewState !== undefined && viewState !== null) {
		editor?.restoreViewState(viewState);
	}
	setModelFolding(model, documentModel.foldingRanges);
}

function applySelection(nextSelectedId: string | undefined): void {
	if (nextSelectedId !== undefined) {
		selectedId = nextSelectedId;
	}
	followDeadSelection();
}

/** Moves a dead selection to its renamed row unless a blocked draft still owns it. */
function followDeadSelection(): void {
	if (selectedId === undefined || rowById.has(selectedId)) {
		return;
	}
	if (staleForNode(selectedId) !== undefined) {
		// The host selection still names the blocked draft; keep it so Details
		// can explain the dead row instead of silently moving to another node.
		return;
	}
	// A patch without a selection still follows a rename the re-scan proved, so
	// the Details panel never targets a dead id (the renamed container or any
	// draft-bearing row under it).
	selectedId = renamedSelection(selectedId);
}

function renamedSelection(id: string): string | undefined {
	let mapped = resolvedRenames.get(id);
	for (const [oldId, newId] of resolvedRenames) {
		mapped = mapped ?? remapNodeId(id, oldId, newId);
	}
	return existingRowId(mapped);
}

function existingRowId(id: string | undefined): string | undefined {
	return id !== undefined && rowById.has(id) ? id : undefined;
}

function refreshRows(): void {
	subtreeIds = subtreeRowIdsOf(selectedId);
	setConditionRows(rows);
	ensureDiscoveredConditionRows();
	applyDisabledCount();
	updateInspector();
}

function refreshPatchedRows(): void {
	subtreeIds = subtreeRowIdsOf(selectedId);
	applyDisabledCount();
	updateInspector();
}

function flushAfterRows(): void {
	// A Ctrl+S that was waiting on the rename (or on a host flush) now owns the
	// remapped drafts: submit them under the new ids and let the save follow the
	// acknowledgements. A draft whose row did not come back stops the save instead.
	if (!saveRequested && flushRequests.size === 0) {
		return;
	}
	if (flushEdits()) {
		saveRequested = false;
		updateDirtyStatus();
		return;
	}
	maybeRequestSave();
}

function applyPatch(patch: EditorRowPatch, nextHeader?: EditorDocumentHeader, nextSelectedId?: string): void {
	localUndoActive = false;
	if (tryApplyInPlacePatch(patch, nextHeader, nextSelectedId)) {
		return;
	}
	const next = rows.slice();
	next.splice(patch.at, patch.remove, ...patch.rows);
	applyRows(next, nextHeader, nextSelectedId);
}

function tryApplyInPlacePatch(
	patch: EditorRowPatch,
	nextHeader?: EditorDocumentHeader,
	nextSelectedId?: string
): boolean {
	if (!isInPlacePatch(patch)) {
		return false;
	}
	const pair = inPlaceRow(patch);
	if (pair === undefined) {
		return false;
	}
	applyInPlacePatch(pair, patch.at, nextHeader, nextSelectedId);
	return true;
}

function isInPlacePatch(patch: EditorRowPatch): boolean {
	return !patch.structural && patch.remove === 1 && patch.rows.length === 1;
}

function inPlaceRow(patch: EditorRowPatch): { existing: EcucRow; incoming: EcucRow } | undefined {
	const existing = rows[patch.at];
	const incoming = patch.rows[0];
	if (existing === undefined || incoming === undefined || existing.id !== incoming.id) {
		return undefined;
	}
	return { existing, incoming };
}

function applyInPlacePatch(
	pair: { existing: EcucRow; incoming: EcucRow },
	at: number,
	nextHeader?: EditorDocumentHeader,
	nextSelectedId?: string
): void {
	const anchor = captureCursor();
	const row = { ...pair.existing, ...pair.incoming };
	rows[at] = row;
	indexRows();
	repaintRowLine(row);
	if (nextHeader !== undefined) {
		header = nextHeader;
	}
	if (nextSelectedId !== undefined) {
		selectedId = nextSelectedId;
	}
	refreshPatchedRows();
	applyDecorations();
	restoreCursor(anchor);
	invalidateNativeFind();
}

function repaintRowLine(row: EcucRow): void {
	const line = documentModel.rowLine.get(row.id);
	if (line === undefined) {
		return;
	}
	repaintLine(line, row);
}

function repaintLine(line: number, row: EcucRow): void {
	if (model === undefined) {
		return;
	}
	const nextLine = syntheticLineOf(line, row, syntheticRowLine(row));
	documentModel.lines[line - 1] = nextLine;
	overlayLocalOnLine(nextLine);
	syncDocumentText();
	pushModelLine(line, nextLine.text);
}

function nativeFindOptions(isRegex: boolean, matchCase: boolean, wordSeparators: string | null): FindOptions {
	return {
		caseSensitive: matchCase,
		wholeWord: wordSeparators !== null && wordSeparators !== undefined,
		regex: isRegex
	};
}

function requestNativeFind(query: string, options: FindOptions): void {
	nativeFind.request(query, options);
}

function nativeMatchesFor(query: string, options: FindOptions): MonacoFindMatch[] {
	return nativeFind.matches(query, options);
}

function mapNativeMatches(result: { matches: FindMatch[] }): MonacoFindMatch[] {
	const out: MonacoFindMatch[] = [];
	const seen = new Set<string>();
	for (const match of result.matches) {
		const found = nativeMatchRange(match);
		if (found === undefined || seen.has(found.key)) {
			continue;
		}
		seen.add(found.key);
		out.push(found.match);
	}
	out.sort((left, right) => monaco.Range.compareRangesUsingStarts(left.range, right.range));
	return out;
}

function nativeMatchRange(match: FindMatch): { key: string; match: MonacoFindMatch } | undefined {
	const line = documentModel.rowLine.get(match.rowId);
	const lineText = lineAt(line);
	if (line === undefined || lineText === undefined) {
		return undefined;
	}
	const range = searchRangeOnLine(lineText, match);
	if (range === undefined) {
		return undefined;
	}
	return {
		key: `${line}:${range.startColumn}:${range.endColumn}`,
		match: {
			range: new monaco.Range(line, range.startColumn, line, range.endColumn),
			matches: [lineText.text.slice(range.startColumn - 1, range.endColumn - 1)]
		} as unknown as MonacoFindMatch
	};
}

function lineAt(line: number | undefined): SyntheticLine | undefined {
	return line === undefined ? undefined : documentModel.lines[line - 1];
}

function nativeFindController(): NativeFindController | null {
	return (editor?.getContribution('editor.contrib.findController') as NativeFindController | null) ?? null;
}

function refreshNativeFind(query: string, options: FindOptions): void {
	if (query === '') {
		return;
	}
	const controller = nativeFindController();
	const state = readFindState(controller);
	if (!revealedFindState(state)) {
		return;
	}
	// A faster keystroke may already have moved the widget past the result that
	// just arrived; never replace the newer query with a stale result set.
	if (!findStateMatches(state, query, options)) {
		return;
	}
	startNativeFind(controller, state, query, options);
}

function readFindState(controller: NativeFindController | null): NativeFindState | undefined {
	return controller?.getState?.();
}

function revealedFindState(state: NativeFindState | undefined): state is NativeFindState {
	return state !== undefined && state.isRevealed;
}

function findStateMatches(state: NativeFindState, query: string, options: FindOptions): boolean {
	return (
		state.searchString === query &&
		state.isRegex === options.regex &&
		state.wholeWord === options.wholeWord &&
		state.matchCase === options.caseSensitive
	);
}

function startNativeFind(
	controller: NativeFindController | null,
	state: NativeFindState,
	query: string,
	options: FindOptions
): void {
	startFindController(controller, state, query, options);
}

function applyNativeFindResult(requestId: number, result: FindResult, error?: string): void {
	nativeFind.applyResult(requestId, result, error);
	// A partial answer is cached for display and normally replaced when the row
	// stream completes. If the stream already finished, no later prefix will
	// invalidate it, so drop the stale prefix and ask once more.
	if (result.partial === true && pendingRows === undefined) {
		nativeFind.invalidate();
		refreshRevealedFind();
	}
}

function nativeFindMatches(result: { matches: FindMatch[] }, error: string | undefined): MonacoFindMatch[] {
	return error === undefined ? mapNativeMatches(result) : [];
}

function invalidateNativeFind(): void {
	nativeFind.invalidate();
	refreshRevealedFind();
}

function refreshRevealedFind(): void {
	const state = readFindState(nativeFindController());
	if (state?.isRevealed === true && state.searchString !== '') {
		refreshNativeFind(state.searchString, findOptionsFromState(state));
	}
}

function findOptionsFromState(state: NativeFindState): FindOptions {
	return {
		caseSensitive: state.matchCase,
		wholeWord: state.wholeWord,
		regex: state.isRegex
	};
}

/** The row field under one find match, in the offsets the engine compares. */
function nativeTargetForRange(range: monaco.Range): ReplaceTarget | undefined {
	const line = documentModel.lines[range.startLineNumber - 1];
	if (line === undefined) {
		return undefined;
	}
	const span = line.searchSpans.find(
		(candidate) =>
			range.startColumn >= candidate.startColumn && range.endColumn <= candidate.endColumn
	);
	if (span === undefined || line.rowId === undefined) {
		return undefined;
	}
	return {
		rowId: line.rowId,
		field: span.field,
		start: range.startColumn - span.startColumn,
		end: range.endColumn - span.startColumn
	};
}

function nativeReplaceTarget(): ReplaceTarget | undefined {
	const state = readFindState(nativeFindController());
	const fromState = state === undefined ? undefined : replaceTargetAtCurrentMatch(state);
	return fromState ?? selectionReplaceTarget();
}

function replaceTargetAtCurrentMatch(state: NativeFindState): ReplaceTarget | undefined {
	const matches = nativeFind.matches(state.searchString, findOptionsFromState(state));
	const match = matchAtPosition(matches, state.matchesPosition - 1);
	return match === undefined ? undefined : nativeTargetForRange(match.range);
}

function matchAtPosition(matches: readonly MonacoFindMatch[], at: number): MonacoFindMatch | undefined {
	return at >= 0 && at < matches.length ? matches[at] : undefined;
}

function selectionReplaceTarget(): ReplaceTarget | undefined {
	const selection = editor?.getSelection();
	if (selection === undefined || selection === null || selection.isEmpty()) {
		return undefined;
	}
	return nativeTargetForRange(
		new monaco.Range(
			selection.startLineNumber,
			selection.startColumn,
			selection.endLineNumber,
			selection.endColumn
		)
	);
}

/** Route the native widget's Replace/Replace All through the Rust replace planner. */
function requestNativeReplace(all: boolean): boolean {
	const state = readFindState(nativeFindController());
	if (!canReplaceFind(state)) {
		return false;
	}
	const target = all ? undefined : nativeReplaceTarget();
	if (isSearchOnlyTarget(all, target)) {
		// Container labels, values and numeric spans can carry a Rust plan. If
		// no span matches, consume the action instead of letting Monaco edit the
		// synthetic text behind the host.
		setDetailsStatus({ message: 'This match is search-only', kind: 'warn' });
		return true;
	}
	postReplaceRequest(state, all, target);
	return true;
}

function isSearchOnlyTarget(all: boolean, target: ReplaceTarget | undefined): boolean {
	return !all && target === undefined;
}

function canReplaceFind(state: NativeFindState | undefined): state is NativeFindState {
	return state !== undefined && state.isRevealed && state.searchString.trim() !== '';
}

function postReplaceRequest(state: NativeFindState, all: boolean, target: ReplaceTarget | undefined): void {
	const requestId = (nativeReplaceRequestId += 1);
	postToHost({
		type: 'replace',
		requestId,
		query: state.searchString,
		options: findOptionsFromState(state),
		replacement: state.replaceString,
		preserveCase: state.preserveCase,
		all,
		match: target
	});
}

function installNativeReplaceBridge(): void {
	const controller = nativeFindController();
	if (controller?.replace === undefined || controller.replaceAll === undefined) {
		return;
	}
	const nativeReplace = controller.replace.bind(controller);
	const nativeReplaceAll = controller.replaceAll.bind(controller);
	controller.replace = function () {
		return requestNativeReplace(false) || nativeReplace();
	};
	controller.replaceAll = function () {
		return requestNativeReplace(true) || nativeReplaceAll();
	};
}

function installNativeFindBridge(target: monaco.editor.ITextModel): void {
	installFindBridge(target, {
		options: nativeFindOptions,
		matches: nativeMatchesFor,
		request: requestNativeFind
	});
}

function applySidebarVisibility(hidden: boolean): void {
	setSidebarHidden(hidden);
	editorToolbar?.setSidebarHidden(hidden);
}

function foldAll(): void {
	applyStreamFolding();
	editor?.trigger('toolbar', 'editor.foldAll', null);
}

function unfoldAll(): void {
	applyStreamFolding();
	editor?.trigger('toolbar', 'editor.unfoldAll', null);
}

interface MultiEdit {
	span: FieldSpan;
	lineText: SyntheticLine;
	text: string;
	row: EcucRow;
}

function handleMultiChange(event: monaco.editor.IModelContentChangedEvent): void {
	if (model === undefined) {
		return;
	}
	const edits = multiChangeEdits(event, model);
	if (edits === null) {
		rebuildModel();
		return;
	}
	for (const edit of edits) {
		applyLocalField(edit.span.nodeId, edit.span.field, edit.text);
	}
}

function multiChangeEdits(
	event: monaco.editor.IModelContentChangedEvent,
	target: monaco.editor.ITextModel
): MultiEdit[] | null {
	const seenLines = new Set<number>();
	const edits: MultiEdit[] = [];
	for (const change of event.changes) {
		const edit = multiChangeEdit(change, seenLines, target);
		if (edit === null) {
			return null;
		}
		appendEdit(edits, edit);
	}
	return edits;
}

function appendEdit(edits: MultiEdit[], edit: MultiEdit | undefined): void {
	if (edit !== undefined) {
		edits.push(edit);
	}
}

function multiChangeEdit(
	change: monaco.editor.IModelContentChange,
	seenLines: Set<number>,
	target: monaco.editor.ITextModel
): MultiEdit | null | undefined {
	if (!isSingleLineChange(change)) {
		return null;
	}
	const line = change.range.startLineNumber;
	if (seenLines.has(line)) {
		// Two edits on one line cannot be mapped to independent fields safely.
		return null;
	}
	seenLines.add(line);
	return lineEdit(line, change.range, target);
}

function isSingleLineChange(change: monaco.editor.IModelContentChange): boolean {
	return change.range.startLineNumber === change.range.endLineNumber && !isMultiline(change.text);
}

function lineEdit(line: number, range: monaco.IRange, target: monaco.editor.ITextModel): MultiEdit | null | undefined {
	const field = lineFieldEdit(line, range, target);
	if (field === undefined) {
		return null;
	}
	const row = rowById.get(field.span.nodeId);
	if (row === undefined || isMultiline(field.text)) {
		return null;
	}
	return { ...field, row };
}

function lineFieldEdit(
	line: number,
	range: monaco.IRange,
	target: monaco.editor.ITextModel
): { span: FieldSpan; lineText: SyntheticLine; text: string } | undefined {
	const lineText = documentModel.lines[line - 1];
	if (lineText === undefined) {
		return undefined;
	}
	const span = spanForRange(lineText, range);
	if (span === undefined) {
		return undefined;
	}
	return { span, lineText, text: fieldText(target.getLineContent(line), lineText, span) };
}

function spanForRange(lineText: SyntheticLine, range: monaco.IRange): FieldSpan | undefined {
	return lineText.fieldSpans.find(
		(candidate) => range.startColumn >= candidate.startColumn && range.endColumn <= candidate.endColumn
	);
}

function fieldText(current: string, lineText: SyntheticLine, span: FieldSpan): string {
	const suffix = lineText.text.slice(span.endColumn - 1);
	return current.slice(span.startColumn - 1, current.length - suffix.length);
}

function isMultiline(text: string): boolean {
	return /[\r\n]/.test(text);
}

/**
 * Attribute a whole-line replacement to the row's single editable span.
 *
 * A Details edit repaints through `pushEditOperations`, so its undo arrives as a
 * full-line change that starts outside the value span. When the unchanged prefix
 * and suffix still surround that span, the replacement is the field's new text
 * and can flow through the same draft path as direct typing. Anything else (a
 * deleted quote, a moved prefix) is a syntax edit and must be restored.
 */
function wholeLineFieldText(line: number, lineText: SyntheticLine): { span: FieldSpan; text: string } | undefined {
	const span = singleFieldSpan(lineText);
	if (span === undefined) {
		return undefined;
	}
	const current = model?.getLineContent(line);
	if (current === undefined) {
		return undefined;
	}
	return wholeLineSpanText(lineText, span, current);
}

function singleFieldSpan(lineText: SyntheticLine): FieldSpan | undefined {
	return lineText.fieldSpans.length === 1 ? lineText.fieldSpans[0] : undefined;
}

function wholeLineSpanText(
	lineText: SyntheticLine,
	span: FieldSpan,
	current: string
): { span: FieldSpan; text: string } | undefined {
	const text = fieldTextFromWholeLine(lineText.text, lineText.fieldSpans, current);
	return text === undefined ? undefined : { span, text };
}

/**
 * Insert a clipboard paste that contains a line break as one escaped line.
 *
 * A synthetic row is one model line, so a raw multi-line insertion would make the
 * model diverge from the row document and be reverted. Intercepting in the capture
 * phase keeps the field draft on the normal single-line path: the text is escaped
 * exactly as the synthetic display escapes it (`\\n`) and the restored caret lands
 * after the inserted span. A single-line paste and a cut are untouched.
 */
function installMultilinePasteGuard(container: HTMLElement): void {
	container.addEventListener('paste', handleMultilinePaste, true);
}

function handleMultilinePaste(event: ClipboardEvent): void {
	const text = pasteText(event);
	if (!shouldEscapePaste(text)) {
		return;
	}
	const selection = editor?.getSelection();
	if (!isSingleLineSelection(selection)) {
		return;
	}
	const span = selectionSpan(selection);
	if (span === undefined) {
		// Outside a field span the paste is not a value edit; let Monaco decide.
		return;
	}
	event.preventDefault();
	event.stopPropagation();
	insertEscapedPaste(selection, text);
}

function pasteText(event: ClipboardEvent): string {
	return event.clipboardData?.getData('text/plain') ?? '';
}

function shouldEscapePaste(text: string): boolean {
	return text !== '' && isMultiline(text) && editor !== undefined && model !== undefined;
}

function isSingleLineSelection(selection: monaco.Selection | null | undefined): selection is monaco.Selection {
	return selection !== undefined && selection !== null && selection.startLineNumber === selection.endLineNumber;
}

function selectionSpan(selection: monaco.Selection): FieldSpan | undefined {
	const lineText = documentModel.lines[selection.startLineNumber - 1];
	return lineText?.fieldSpans.find(
		(candidate) =>
			selection.startColumn >= candidate.startColumn && selection.endColumn <= candidate.endColumn
	);
}

function insertEscapedPaste(selection: monaco.Selection, text: string): void {
	editor?.executeEdits('paste', [
		{ range: selection, text: escapeNewlines(text), forceMoveMarkers: true }
	]);
}

function handleEdit(event: monaco.editor.IModelContentChangedEvent): void {
	if (isApplyingEdit()) {
		return;
	}
	lastUserEditAt = Date.now();
	if (event.changes.length > 1) {
		handleMultiChange(event);
		return;
	}
	const change = event.changes[0];
	if (!isSingleLineChange(change)) {
		rebuildModel();
		return;
	}
	applyChange(change);
}

function isApplyingEdit(): boolean {
	return applyingModel || model === undefined;
}

function applyChange(change: monaco.editor.IModelContentChange): void {
	const line = change.range.startLineNumber;
	const lineText = documentModel.lines[line - 1];
	const span = lineText === undefined ? undefined : spanForRange(lineText, change.range);
	if (lineText === undefined || span === undefined) {
		recoverWholeLine(line, change);
		return;
	}
	applyTypedField(line, lineText, span);
}

function recoverWholeLine(line: number, change: monaco.editor.IModelContentChange): void {
	const lineText = documentModel.lines[line - 1];
	if (lineText === undefined || !isFullLineChange(lineText, change)) {
		// Only a whole-line replacement can be the undo of a programmatic repaint;
		// a one-character change outside the span (a deleted quote) stays a syntax
		// edit, because quotes and value characters are indistinguishable there.
		restoreModelLine(line, { lineNumber: change.range.startLineNumber, column: change.range.startColumn });
		return;
	}
	const recovered = wholeLineFieldText(line, lineText);
	if (!canRecover(recovered)) {
		restoreModelLine(line, { lineNumber: change.range.startLineNumber, column: change.range.startColumn });
		return;
	}
	applyLocalField(recovered.span.nodeId, recovered.span.field, recovered.text);
}

function isFullLineChange(lineText: SyntheticLine, change: monaco.editor.IModelContentChange): boolean {
	return change.range.startColumn === 1 && change.range.endColumn === lineText.text.length + 1;
}

function canRecover(
	recovered: { span: FieldSpan; text: string } | undefined
): recovered is { span: FieldSpan; text: string } {
	return recovered !== undefined && rowById.has(recovered.span.nodeId);
}

function applyTypedField(line: number, lineText: SyntheticLine, span: FieldSpan): void {
	const text = typedFieldText(line, lineText, span);
	if (isMultiline(text)) {
		restoreModelLine(line);
		return;
	}
	const row = rowById.get(span.nodeId);
	if (row === undefined) {
		restoreModelLine(line);
		return;
	}
	// Keep the local map in sync while the host round-trip is in flight.
	applyLocalField(span.nodeId, span.field, text);
}

function typedFieldText(line: number, lineText: SyntheticLine, span: FieldSpan): string {
	const current = model?.getLineContent(line) ?? '';
	return fieldText(current, lineText, span);
}

function restoreModelLine(line: number, restoreAt?: monaco.IPosition): void {
	const text = documentModel.lines[line - 1]?.text;
	if (text === undefined) {
		return;
	}
	pushLineText(line, text, restoreAt);
}

function revertToAccepted(): void {
	for (const invalid of invalidEdits.values()) {
		syncDetailsField(invalid.nodeId, invalid.field, invalid.display);
	}
	clearPendingEdits();
	invalidEdits.clear();
	saveRequested = false;
	documentModel = buildSyntheticDocument(rows, header);
	rebuildModel();
	updateInspector();
	applyDecorations();
	updateErrorState();
}

function rebuildModel(): void {
	if (model === undefined) {
		return;
	}
	const anchor = captureCursor();
	const viewState = editor?.saveViewState();
	documentModel.text = documentModel.lines.map((line) => line.text).join('\n');
	writeModelText(`${documentModel.text}\n`);
	if (viewState !== undefined && viewState !== null) {
		editor?.restoreViewState(viewState);
	}
	restoreCursor(anchor);
	invalidateNativeFind();
}

/** Undo the local draft stack; true keeps the host undo command out of the way. */
function localUndo(): boolean {
	if (!hasLocalDraftStack()) {
		return false;
	}
	undoModel();
	localUndoActive = true;
	return true;
}

/** Redo the local draft stack; true keeps the host redo command out of the way. */
function localRedo(): boolean {
	if (!hasLocalDraftStack()) {
		return false;
	}
	redoModel();
	localUndoActive = true;
	return true;
}

function undoModel(): void {
	const current = editor?.getModel();
	if (current !== undefined && current !== null && current.canUndo()) {
		// The model stack owns keystrokes and the programmatic Details repaint.
		// `editor.trigger('undo')` would hit the host-undo action registered below.
		current.undo();
	}
}

function redoModel(): void {
	const current = editor?.getModel();
	if (current !== undefined && current !== null && current.canRedo()) {
		current.redo();
	}
}

function hasLocalDraftStack(): boolean {
	return localDraftExists() || localUndoActive;
}

function installShortcuts(): void {
	if (editor === undefined) {
		return;
	}
	editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyZ, function () {
		if (undoHistory()) {
			return;
		}
		postToHost({ type: 'undo' });
	});
	editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyZ, function () {
		if (redoHistory()) {
			return;
		}
		postToHost({ type: 'redo' });
	});
	editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyY, function () {
		if (redoHistory()) {
			return;
		}
		postToHost({ type: 'redo' });
	});
	editor.addCommand(monaco.KeyCode.F2, function () {
		if (selectedId !== undefined) {
			beginDetailsEdit(selectedId);
		}
	});
	editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, function () {
		if (selectedId !== undefined) {
			postToHost({ type: 'reveal', nodeId: selectedId });
		}
	});
	editor.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.Enter, function () {
		if (selectedId !== undefined) {
			postToHost({ type: 'reveal', nodeId: selectedId });
		}
	});
	editor.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.KeyZ, function () {
		const current = editor?.getOption(monaco.editor.EditorOption.wordWrap);
		editor?.updateOptions({ wordWrap: current === 'off' ? 'on' : 'off' });
	});
}

function registerEditorActions(): void {
	if (editor === undefined) {
		return;
	}
	editor.addAction({
		id: 'undo',
		label: 'Undo',
		run: function () {
			if (undoHistory()) {
				return;
			}
			postToHost({ type: 'undo' });
		}
	});
	editor.addAction({
		id: 'redo',
		label: 'Redo',
		run: function () {
			if (redoHistory()) {
				return;
			}
			postToHost({ type: 'redo' });
		}
	});
	editor.addAction({
		id: 'arxml.duplicateElement',
		label: 'Duplicate ECUC element',
		contextMenuGroupId: 'arxml',
		run: function () {
			if (selectedId !== undefined) {
				postToHost({ type: 'duplicate', nodeId: selectedId });
			}
		}
	});
	editor.addAction({
		id: 'arxml.deleteElement',
		label: 'Delete ECUC element',
		contextMenuGroupId: 'arxml',
		run: function () {
			if (selectedId !== undefined) {
				postToHost({ type: 'delete', nodeId: selectedId });
			}
		}
	});
}

function dispatchDocumentMessage(message: EditorProviderToWebview): boolean {
	return (
		dispatchDocumentContent(message) ||
		dispatchDocumentRowsMessage(message) ||
		dispatchDetailsMessage(message) ||
		dispatchConditionsMessage(message)
	);
}

/** Only the selected node's cross-file details changed; rows stay untouched. */
function dispatchDetailsMessage(message: EditorProviderToWebview): boolean {
	if (message.type !== 'details') {
		return false;
	}
	handleDetailsMessage(message);
	return true;
}

function handleDetailsMessage(message: EditorMessage<'details'>): void {
	const at = rowIndexById.get(message.nodeId);
	if (at === undefined) {
		return;
	}
	const current = rows[at];
	const next: EcucRow = { ...current };
	if (message.definition === undefined) {
		delete next.definition;
	} else {
		next.definition = message.definition;
	}
	if (message.definitionCount === undefined) {
		delete next.definitionCount;
	} else {
		next.definitionCount = message.definitionCount;
	}
	rows[at] = next;
	rowById.set(next.id, next);
	if (selectedId === next.id) {
		updateInspector();
	}
}

function dispatchDocumentContent(message: EditorProviderToWebview): boolean {
	if (message.type === 'document') {
		handleDocumentMessage(message);
		return true;
	}
	if (message.type === 'documentPatch') {
		handleDocumentPatchMessage(message);
		return true;
	}
	return false;
}

function dispatchDocumentRowsMessage(message: EditorProviderToWebview): boolean {
	if (message.type === 'documentRows') {
		handleDocumentRowsMessage(message);
		return true;
	}
	if (message.type === 'parseProgress') {
		handleParseProgressMessage(message);
		return true;
	}
	return false;
}

function dispatchConditionsMessage(message: EditorProviderToWebview): boolean {
	if (message.type === 'conditions') {
		handleConditionsMessage(message);
		return true;
	}
	return false;
}

function dispatchEditMessage(message: EditorProviderToWebview): boolean {
	return dispatchEditAckMessage(message) || dispatchDirtyMessage(message);
}

/** The host's answer to one edit or its flush handshake. */
function dispatchEditAckMessage(message: EditorProviderToWebview): boolean {
	if (message.type === 'editResult') {
		handleEditResult(message);
		return true;
	}
	if (message.type === 'flushEdits') {
		handleFlushEditsMessage(message);
		return true;
	}
	return false;
}

/** The document's dirty flag and the rows a merge copy left unsaved. */
function dispatchDirtyMessage(message: EditorProviderToWebview): boolean {
	if (message.type === 'dirty') {
		handleDirtyMessage(message);
		return true;
	}
	if (message.type === 'copyDirty') {
		handleCopyDirtyMessage(message);
		return true;
	}
	return false;
}

function dispatchSearchMessage(message: EditorProviderToWebview): boolean {
	if (message.type === 'select') {
		handleSelectMessage(message);
		return true;
	}
	if (message.type === 'findResult') {
		handleFindResultMessage(message);
		return true;
	}
	if (message.type === 'replaceResult') {
		handleReplaceResultMessage(message);
		return true;
	}
	return false;
}

function dispatchStatusMessage(message: EditorProviderToWebview): boolean {
	if (message.type === 'notice') {
		handleNoticeMessage(message);
		return true;
	}
	if (message.type === 'error') {
		handleErrorMessage(message);
		return true;
	}
	return false;
}

function dispatchUiMessage(message: EditorProviderToWebview): boolean {
	if (message.type === 'settings') {
		handleSettingsMessage(message);
		return true;
	}
	if (message.type === 'theme') {
		handleThemeMessage(message);
		return true;
	}
	return false;
}

function dispatchChromeMessage(message: EditorProviderToWebview): void {
	if (dispatchStatusMessage(message)) {
		return;
	}
	dispatchUiMessage(message);
}

function dispatchEditorMessage(message: EditorProviderToWebview): void {
	if (dispatchDocumentMessage(message)) {
		return;
	}
	if (dispatchEditMessage(message)) {
		return;
	}
	if (dispatchSearchMessage(message)) {
		return;
	}
	dispatchChromeMessage(message);
}

function handleMessage(message: EditorProviderToWebview): void {
	if (!message || typeof message.type !== 'string') {
		return;
	}
	handleDetailsEditorMessage(message);
	dispatchEditorMessage(message);
}

function acceptRevision(revision: unknown): boolean {
	if (typeof revision !== 'number') {
		return true;
	}
	if (revision < hostRevision) {
		return false;
	}
	hostRevision = revision;
	hostAcks = true;
	return true;
}

function beginAuthoritativePush(): 'edit' | 'history' | undefined {
	const expected = expectedPushes.shift();
	if (expected === undefined) {
		editorHistory.clear();
	}
	return expected;
}

function isIntermediateEdit(expected: 'edit' | 'history' | undefined): boolean {
	return expected === 'edit' && hostStepInFlight;
}

function endAuthoritativePush(expected: 'edit' | 'history' | undefined): void {
	if (expected === 'history') {
		finishHostStep();
	}
}

/** Finishes the history step of a row sequence abandoned for a newer revision. */
function abandonPendingRows(): void {
	const pending = pendingRows;
	pendingRows = undefined;
	rowStreamBuilder = undefined;
	clearStreamRefreshTimer();
	streamScheduler.discard();
	if (pending !== undefined) {
		endAuthoritativePush(pending.expected);
	}
}

function handleDocumentMessage(message: EditorMessage<'document'>): void {
	if (!acceptRevision(message.document.revision)) {
		return;
	}
	abandonPendingRows();
	streamProgressText = undefined;
	streamProgressReady = false;
	editorToolbar?.setProgress(undefined);
	const expected = beginAuthoritativePush();
	optimisticValues.clear();
	applySettings(message.document.settings);
	const revision = message.document.revision ?? hostRevision;
	rowBatches.begin(revision);
	pendingRows = {
		selectedId: message.document.selectedId,
		header: message.document.header,
		expected
	};
	if (rows.length === 0) {
		applyRows([], message.document.header, message.document.selectedId);
	}
}

function handleDocumentRowsMessage(message: EditorMessage<'documentRows'>): void {
	if (message.revision < hostRevision || pendingRows === undefined) {
		return;
	}
	const accepted = rowBatches.accept(message);
	if (accepted === undefined) {
		return;
	}
	if (accepted.rows.length > 0 || accepted.complete) {
		streamScheduler.enqueue(accepted.rows, accepted.complete);
	}
}

function renderStreamProgress(): void {
	if (streamProgressReady && pendingRows === undefined && !streamScheduler.hasPending) {
		editorToolbar?.setProgress(undefined);
		return;
	}
	if (streamProgressText !== undefined) {
		editorToolbar?.setProgress(streamProgressText);
	} else if (streamProgressReady) {
		editorToolbar?.setProgress(undefined);
	}
}

function handleParseProgressMessage(message: EditorMessage<'parseProgress'>): void {
	if (message.revision < hostRevision) {
		return;
	}
	if (message.phase === 'ready') {
		streamProgressReady = true;
		renderStreamProgress();
		return;
	}
	streamProgressReady = false;
	streamProgressText =
		message.rowsTotal === undefined
			? `parsing ${message.rowsDone} rows`
			: `parsing ${message.rowsDone}/${message.rowsTotal} rows`;
	renderStreamProgress();
}

function handleDocumentPatchMessage(message: EditorMessage<'documentPatch'>): void {
	if (!acceptRevision(message.revision)) {
		return;
	}
	const expected = beginAuthoritativePush();
	if (isIntermediateEdit(expected)) {
		// The user undid this edit while it was in flight; the queued history step
		// will paint the final rows, so skip the intermediate value to avoid a flicker.
		return;
	}
	optimisticValues.clear();
	const neededRows = message.patch.at + message.patch.remove;
	if (neededRows > rows.length) {
		streamScheduler.flushThrough(() => rows.length >= neededRows);
	}
	applyPatch(message.patch, message.header, message.selectedId);
	validateHistory(editorHistory.entries[editorHistory.cursor - 1]);
	updateErrorState();
	endAuthoritativePush(expected);
}

function handleDirtyMessage(message: EditorMessage<'dirty'>): void {
	if (typeof message.revision !== 'number' || typeof message.dirty !== 'boolean') {
		return;
	}
	hostAcks = true;
	hostRevision = Math.max(hostRevision, message.revision);
}

function handleCopyDirtyMessage(message: EditorMessage<'copyDirty'>): void {
	if (!Array.isArray(message.rows)) {
		return;
	}
	copiedIds = new Set(message.rows.filter((row): row is string => typeof row === 'string'));
	applyDecorations();
}

function handleFlushEditsMessage(message: EditorMessage<'flushEdits'>): void {
	if (typeof message.requestId !== 'number') {
		return;
	}
	flushRequests.add(message.requestId);
	// A stale draft leaves `pendingEdits` non-empty, so the flush is never
	// acknowledged and the host save waits rather than writing past it.
	flushScheduledWriteThrough();
	maybeAcknowledgeFlush();
}

function handleSettingsMessage(message: EditorMessage<'settings'>): void {
	applySettings(message.settings);
}

function handleThemeMessage(_message: EditorMessage<'theme'>): void {
	defineEcucTheme();
	monaco.editor.setTheme('arxml-ecuc-theme');
}

function handleConditionsMessage(message: EditorMessage<'conditions'>): void {
	renderConditionEntries(message.entries);
}

function handleSelectMessage(message: EditorMessage<'select'>): void {
	if (!rowById.has(message.nodeId) && streamScheduler.hasPending) {
		streamScheduler.flushThrough(() => rowById.has(message.nodeId) || !streamScheduler.hasPending);
	}
	if (rowById.has(message.nodeId)) {
		setSelection(message.nodeId, true);
	}
}

function handleFindResultMessage(message: EditorMessage<'findResult'>): void {
	applyNativeFindResult(message.requestId, message.result, message.error);
}

function handleReplaceResultMessage(message: EditorMessage<'replaceResult'>): void {
	if (!message.result.ok) {
		reportReplaceFailure(message.result.reason);
		return;
	}
	// The host applied the Rust plan. Re-run the open query against the new
	// document instead of the synthetic text Monaco replaced locally.
	invalidateNativeFind();
}

function reportReplaceFailure(reason: string | undefined): void {
	if (reason !== undefined) {
		setDetailsStatus({ message: reason, kind: 'warn' });
	}
}

function handleNoticeMessage(message: EditorMessage<'notice'>): void {
	if (message.scope === 'conditions') {
		setConditionsStatus(message.message || '');
		return;
	}
	applyNotice(message);
}

function applyNotice(message: EditorMessage<'notice'>): void {
	revertOnStaleNotice(message);
	showNoticeStatus(message);
}

function revertOnStaleNotice(message: EditorMessage<'notice'>): void {
	// A revisioned host answers every field edit with an `editResult`, which
	// restores exactly the refused field and keeps newer edits. The blanket
	// restore here is only for a host that predates that acknowledgement.
	if (hasPendingEdits() && !hostAcks && message.kind === 'warn') {
		revertToAccepted();
	}
}

function showNoticeStatus(message: EditorMessage<'notice'>): void {
	if (!refusalShownInDetails(message, getSidebarState().tab !== 'details')) {
		setDetailsStatus(message);
	}
}

function handleErrorMessage(message: EditorMessage<'error'>): void {
	setDetailsStatus({ message: message.message, kind: 'warn' });
}

type EditorOptionsUpdate = Parameters<monaco.editor.IStandaloneCodeEditor['updateOptions']>[0];

function applySettings(settings: MonacoSettings | undefined): void {
	if (editor === undefined || settings === undefined) {
		return;
	}
	editor.updateOptions(settingsOptions(settings));
}

function settingsOptions(settings: MonacoSettings): EditorOptionsUpdate {
	return {
		...fontSettings(settings),
		...wrapSettings(settings),
		...guideSettings(settings),
		...cursorSettings(settings),
		...renderSettings(settings)
	};
}

function fontSettings(settings: MonacoSettings): EditorOptionsUpdate {
	return {
		...fontFamilySetting(settings),
		...fontSizeSetting(settings),
		...lineHeightSetting(settings),
		...fontWeightSetting(settings)
	};
}

function fontFamilySetting(settings: MonacoSettings): EditorOptionsUpdate {
	return settings.fontFamily !== undefined ? { fontFamily: settings.fontFamily } : {};
}

function fontSizeSetting(settings: MonacoSettings): EditorOptionsUpdate {
	return settings.fontSize !== undefined ? { fontSize: settings.fontSize } : {};
}

function lineHeightSetting(settings: MonacoSettings): EditorOptionsUpdate {
	return settings.lineHeight !== undefined && settings.lineHeight > 0 ? { lineHeight: settings.lineHeight } : {};
}

function fontWeightSetting(settings: MonacoSettings): EditorOptionsUpdate {
	return settings.fontWeight !== undefined ? { fontWeight: settings.fontWeight } : {};
}

function wrapSettings(settings: MonacoSettings): EditorOptionsUpdate {
	return {
		...(settings.wordWrap !== undefined ? { wordWrap: settings.wordWrap } : {}),
		...(settings.wordWrapColumn !== undefined ? { wordWrapColumn: settings.wordWrapColumn } : {})
	};
}

function guideSettings(settings: MonacoSettings): EditorOptionsUpdate {
	return {
		...(settings.minimap !== undefined ? { minimap: { enabled: settings.minimap } } : {}),
		...stickyScrollSetting(settings),
		...indentationGuideSetting(settings)
	};
}

function stickyScrollSetting(settings: MonacoSettings): EditorOptionsUpdate {
	return settings.stickyScroll !== undefined
		? { stickyScroll: { enabled: settings.stickyScroll, defaultModel: 'foldingProviderModel' } }
		: {};
}

function indentationGuideSetting(settings: MonacoSettings): EditorOptionsUpdate {
	if (!hasGuideSetting(settings)) {
		return {};
	}
	return {
		guides: {
			indentation: indentationGuides(settings),
			bracketPairs: bracketPairGuides(settings)
		}
	};
}

function hasGuideSetting(settings: MonacoSettings): boolean {
	return settings.indentationGuides !== undefined || settings.bracketPairGuides !== undefined;
}

function indentationGuides(settings: MonacoSettings): boolean {
	return settings.indentationGuides ?? true;
}

function bracketPairGuides(settings: MonacoSettings): boolean | 'active' {
	return settings.bracketPairGuides ?? false;
}

function cursorSettings(settings: MonacoSettings): EditorOptionsUpdate {
	return {
		...(settings.cursorStyle !== undefined ? { cursorStyle: settings.cursorStyle } : {}),
		...(settings.cursorBlinking !== undefined ? { cursorBlinking: settings.cursorBlinking } : {}),
		...(settings.smoothScrolling !== undefined ? { smoothScrolling: settings.smoothScrolling } : {})
	};
}

function renderSettings(settings: MonacoSettings): EditorOptionsUpdate {
	return settings.renderWhitespace !== undefined ? { renderWhitespace: settings.renderWhitespace } : {};
}

function mountToolbar(): void {
	editorToolbar = new EditorToolbar({
		onCollapseAll: foldAll,
		onExpandAll: unfoldAll,
		onToggleSidebar: function () {
			applySidebarVisibility(!getSidebarState().hidden);
		}
	});
	editorToolbar.mount();
	editorToolbar.setSidebarHidden(getSidebarState().hidden);
}

function mountDetails(): void {
	detailsBody = document.getElementById('sb-details-body');
	detailsStatus = document.getElementById('details-status');
	setDetailsEditorHost({
		...detailsEditorHostBase(
			function (id) {
				return rowById.get(id);
			},
			function () {
				return selectedId;
			},
			function () {
				applySidebarVisibility(false);
			}
		),
		renderedItem: function () {
			return undefined;
		},
		selectItem: function (item) {
			const id = item && item.dataset ? item.dataset.nodeId : undefined;
			if (typeof id === 'string') {
				setSelection(id, true);
			}
		},
		setSelection: function (id) {
			setSelection(id);
		},
		postSelect: function (id) {
			postToHost({ type: 'select', nodeId: id });
		},
		focusRow: function (id) {
			if (!rowById.has(id)) {
				return false;
			}
			revealRow(id, true);
			return true;
		},
		updateInspector,
		previewEdit: function (message) {
			const field: EditField =
				message.field === 'shortName' || message.field === 'definitionRef' ? message.field : 'value';
			applyLocalField(message.nodeId, field, message.value);
		},
		commitEdit: function (message) {
			postToHost(message);
		}
	});
}

function mountStaleBanner(): void {
	staleBanner = document.getElementById('editor-stale-banner');
	const discard = document.getElementById('editor-stale-discard');
	const reload = document.getElementById('editor-stale-reload');
	if (discard !== null) {
		discard.addEventListener('click', function () {
			discardStaleDrafts();
		});
	}
	if (reload !== null) {
		reload.addEventListener('click', function () {
			reloadRows();
		});
	}
	renderStaleBanner();
}

async function mountEditor(): Promise<void> {
	resetVsCodeApi();
	postToHost({ type: 'bootStarted' });
	resetDetailsEditorState();
	reportError = installConsoleErrors(window, console, 'ECUC editor').report;
	const container = document.getElementById('tree');
	if (container === null) {
		return;
	}
	container.textContent = '';
	container.className = 'monaco-ecuc-host';
	container.removeAttribute('role');
	container.setAttribute('aria-label', 'ECUC values');

	await ensureMonacoEnvironment();
	defineEcucTheme();
	model = monaco.editor.createModel('', 'arxml-ecuc');
	setModelFolding(model, documentModel.foldingRanges);
	installNativeFindBridge(model);
	editor = createEcucEditor(container, model);
	installMultilinePasteGuard(container);
	installNativeReplaceBridge();
	if ((window as unknown as { __PREVIEW__?: unknown }).__PREVIEW__ !== undefined) {
		(window as unknown as { __ARXML_EDITOR__?: unknown }).__ARXML_EDITOR__ = editor;
	}
	editor.onDidChangeModelContent(handleEdit);
	editor.onDidChangeCursorPosition(handleCursorPosition);
	editor.onDidChangeCursorSelection(function () {
		updateInputGate();
	});
	editor.onDidBlurEditorText(flushScheduledWriteThrough);
	window.addEventListener('beforeunload', function (event) {
		if (localDraftExists()) {
			event.preventDefault();
			event.returnValue = '';
		}
	});

	setSidebarState(readPageState<SidebarUiState>());
	setSidebarPersistence(function () {
		writePageState(getSidebarState());
	});
	mountSidebarShell();
	mountToolbar();
	mountDetails();
	mountConditionsPanel();
	errorStrip = document.getElementById('editor-error-strip');
	mountStaleBanner();
	document.addEventListener('keydown', handleSaveShortcut, true);
	setConditionRows([]);
	setConditionsCallback(function (entries) {
		postToHost({ type: 'conditions', entries });
	});
	setConditionsErrorReporter(reportError);

	installShortcuts();
	registerEditorActions();
	updateInputGate();
	handleThemeChanges();
	mounted = true;
	postToHost({ type: 'ready' });
	for (const message of pendingMessages) {
		handleMessage(message);
	}
	pendingMessages.length = 0;
}

function handleCursorPosition(event: monaco.editor.ICursorPositionChangedEvent): void {
	if (applyingModel || restoringView) {
		// A document/patch rebuild resets the cursor before the host's selected
		// row is applied. Treating that as a user move would rebuild the inspector
		// for the wrong row and detach the focused Details control.
		return;
	}
	const id = rowIdAtLine(event.position.lineNumber);
	if (cursorSelectionChanged(id)) {
		setSelection(id);
		postToHost({ type: 'select', nodeId: id });
	}
}

function cursorSelectionChanged(id: string | undefined): id is string {
	return id !== undefined && id !== selectedId;
}

function handleSaveShortcut(event: KeyboardEvent): void {
	if (!isSaveShortcut(event)) {
		return;
	}
	event.preventDefault();
	event.stopPropagation();
	requestSave();
}

function isSaveShortcut(event: KeyboardEvent): boolean {
	return isCommandKey(event) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 's';
}

function isCommandKey(event: KeyboardEvent): boolean {
	return event.ctrlKey || event.metaKey;
}

function handleThemeChanges(): void {
	const observer = new MutationObserver(function () {
		defineEcucTheme();
		monaco.editor.setTheme('arxml-ecuc-theme');
	});
	observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
}

if (typeof document !== 'undefined' && document.getElementById('tree')) {
	void mountEditor();
}
