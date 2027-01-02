/**
 * The semantic diff panel.
 *
 * Small sides are plain `TextDocument`s so unsaved buffers are compared. A side
 * above the text-document sync ceiling is a host-owned `EcucDocument` buffer read
 * through `workspace.fs`, with the same copy/merge/save/search features.
 *
 * Refresh runs after a short debounce and updates only the edited side's engine
 * document incrementally; a failed update or whole-file reload reopens that side
 * alone. The page keeps its view mode, swap state, collapse set, selection, search
 * and scroll. If a side stops being ECUC while the panel is open, the last good
 * document stays visible with an error banner instead of silently showing stale
 * ranges.
 */
import { randomBytes } from 'crypto';
import * as vscode from 'vscode';
import type { MissingAncestor } from '../core/copy/copyTypes';
import { copiedRowKeys } from '../core/copy/copyDirty';
import type { CopyDirtyRows } from '../core/copy/copyDirty';
import { SORT_EXCEPTIONS } from '../core/ecuc/order';
import { FileLabel, compareTitle } from '../core/diff/diffModel';
import type { DiffCell, DiffDocument, DiffRow } from '../core/diff/diffModel';
import { applyDiffPatch } from '../core/diff/diffPatch';
import type { CoreEngine, EngineCopyRequest, EngineDiffPatchResult, EngineDiffSide, EngineTextChange } from './engine/coreEngine';
import { diffShell } from './webviewShell';
import { fileName } from './compareSelection';
import { gateReason, VIEW_TYPE } from './ecucCustomEditorProvider';
import { diffDecisionFor } from '../core/ecuc/documentSize';
import { revealRangeInTextEditor } from './navigation';
import { watchBoot } from './bootWatchdog';
import { copyDirty } from './copyDirty';
import { CopyClock, logCopyTiming } from './copyTiming';
import { isDiffWebviewMessage } from '../diffProtocol';
import type { DiffNoticeAction, DiffWebviewToProvider } from '../diffProtocol';
import { EcucDocument, TEXT_DOCUMENT_SYNC_LIMIT_BYTES, decodeEcucBytes, detectEcucEncoding } from './ecucDocument';

/** Re-scan debounce: one edit produces one refresh. */
const REFRESH_DEBOUNCE_MS = 150;

/** How long the page may take to report `ready` before the host warns. */
const BOOT_TIMEOUT_MS = 10_000;

function label(uri: vscode.Uri): FileLabel {
	return { name: fileName(uri), path: uri.fsPath };
}

/** The pane label, with the unsaved-edit marker VS Code uses in its own titles. */
function paneLabel(name: string, dirty: boolean): string {
	return dirty ? `${name} •` : name;
}

/** The panel's initial match mode, from the setting. */
function semanticDefault(): boolean {
	return vscode.workspace.getConfiguration('arxmlScope.diff').get<boolean>('semanticMatching', true);
}

/**
 * One compared side. Small files use VS Code's text document; large files use a
 * host-owned buffer. Both expose the same edit/save/reveal surface so every diff
 * feature is implemented once.
 */
export interface DiffSide {
	readonly uri: vscode.Uri;
	text(): string;
	version(): number;
	dirty(): boolean;
	sizeBytes(): number;
	save(): Promise<DiffSaveOutcome>;
	applyEdit(start: number, end: number, text: string): Promise<boolean>;
	/** Re-reads the file from disk (buffer side) or accepts the live text (text side). */
	reload(): Promise<void>;
	reveal(
		range: { start: number; end: number },
		viewColumn?: vscode.ViewColumn,
		mode?: 'replace' | 'beside'
	): Promise<void>;
	dispose?(): void;
}

/** One side opened in the engine; the version and text make a toggle safely reuse it. */
interface PreparedSide {
	side: DiffSide;
	version: number;
	docId: number;
	/** Exact text last sent to the engine for this side. */
	text: string;
}

/** Both sides, or `undefined` when either cannot be read (the read already warned). */
async function readBoth(
	leftUri: vscode.Uri,
	rightUri: vscode.Uri,
	bufferSideLimitBytes: number,
	revealTarget?: DiffPanelOptions['revealTarget']
): Promise<{ left: DiffSide; right: DiffSide } | undefined> {
	const left = await readDiffSide(leftUri, bufferSideLimitBytes, revealTarget);
	if (!left) {
		return undefined;
	}
	const right = await readDiffSide(rightUri, bufferSideLimitBytes, revealTarget);
	if (!right) {
		left.dispose?.();
		return undefined;
	}
	return { left, right };
}

function disposeSides(sides: { left: DiffSide; right: DiffSide }): void {
	sides.left.dispose?.();
	sides.right.dispose?.();
}

/** Refuses a side pair that is no longer ECUC, after one warning. */
function refuseSides(
	sides: { left: DiffSide; right: DiffSide }
): { left: DiffSide; right: DiffSide } | undefined {
	const reason = firstGateReason(sides.left, sides.right);
	if (!reason) {
		return sides;
	}
	void vscode.window.showWarningMessage(reason);
	disposeSides(sides);
	return undefined;
}

/** Picks the adapter from the on-disk size without opening a text document first. */
export async function readDiffSide(
	uri: vscode.Uri,
	bufferSideLimitBytes: number,
	revealTarget?: DiffPanelOptions['revealTarget']
): Promise<DiffSide | undefined> {
	if (uri.scheme !== 'file') {
		return textSide(uri);
	}
	const size = await fileSize(uri);
	if (size === undefined) {
		return undefined;
	}
	return size > bufferSideLimitBytes ? BufferDiffSide.open(uri, revealTarget) : textSide(uri, size);
}

async function textSide(uri: vscode.Uri, diskSize?: number): Promise<DiffSide | undefined> {
	const document = await readDocument(uri);
	return document === undefined ? undefined : new TextDiffSide(document, diskSize);
}

async function fileSize(uri: vscode.Uri): Promise<number | undefined> {
	try {
		return (await vscode.workspace.fs.stat(uri)).size;
	} catch (error) {
		warnUnreadable(uri, error);
		return undefined;
	}
}

/** Opens both sides in the engine and builds their first document. */
async function firstDocument(
	engine: CoreEngine,
	sides: { left: DiffSide; right: DiffSide },
	leftLabel: FileLabel,
	rightLabel: FileLabel
): Promise<{ preparedLeft: PreparedSide; preparedRight: PreparedSide; current: DiffDocument } | undefined> {
	try {
		const preparedLeft = await prepareSide(engine, sides.left);
		const preparedRight = await prepareSide(engine, sides.right);
		const current = await engine.computeDiff(
			engineSide(preparedLeft, leftLabel),
			engineSide(preparedRight, rightLabel),
			{ semanticMatching: semanticDefault() }
		);
		return { preparedLeft, preparedRight, current };
	} catch (error) {
		void vscode.window.showWarningMessage(`The comparison could not be built: ${errorMessage(error)}`);
		return undefined;
	}
}

/** One contiguous UTF-16 edit between two snapshots, or `undefined` when they match. */
export function deriveTextEdit(previous: string, next: string): EngineTextChange | undefined {
	if (previous === next) {
		return undefined;
	}
	const shortest = Math.min(previous.length, next.length);
	let start = 0;
	while (start < shortest) {
		const before = codePointAt(previous, start);
		const after = codePointAt(next, start);
		if (before.codePoint !== after.codePoint) {
			break;
		}
		start += before.size;
	}
	let previousEnd = previous.length;
	let nextEnd = next.length;
	while (previousEnd > start && nextEnd > start) {
		const before = codePointBefore(previous, previousEnd);
		const after = codePointBefore(next, nextEnd);
		if (before.codePoint !== after.codePoint) {
			break;
		}
		previousEnd -= before.size;
		nextEnd -= after.size;
	}
	return { start, end: previousEnd, text: next.slice(start, nextEnd) };
}

function codePointAt(text: string, at: number): { codePoint: number; size: number } {
	const codePoint = text.codePointAt(at) ?? 0;
	return { codePoint, size: codePoint > 0xffff ? 2 : 1 };
}

function codePointBefore(text: string, end: number): { codePoint: number; size: number } {
	const low = text.charCodeAt(end - 1);
	if (low >= 0xdc00 && low <= 0xdfff && end >= 2) {
		const high = text.charCodeAt(end - 2);
		if (high >= 0xd800 && high <= 0xdbff) {
			return { codePoint: ((high - 0xd800) << 10) + (low - 0xdc00) + 0x10000, size: 2 };
		}
	}
	return { codePoint: low, size: 1 };
}

/** A reload that replaced most of the buffer is reopened instead of uploaded as one edit. */
function isFullReloadReplacement(
	previous: string,
	next: string,
	edit: EngineTextChange
): boolean {
	const longest = Math.max(previous.length, next.length);
	if (longest === 0) {
		return false;
	}
	const kept = previous.length - (edit.end - edit.start);
	return kept * 2 < longest;
}

/** The engine builds the rows and the diff; the host only uploads text. */
export async function prepareSide(engine: CoreEngine, side: DiffSide): Promise<PreparedSide> {
	let uploaded = side.text();
	let uploadedVersion = side.version();
	const docId = await engine.openDocument(
		side.uri.toString(),
		() => {
			uploaded = side.text();
			uploadedVersion = side.version();
			return uploaded;
		},
		{
			sort: 'all',
			sortExcept: SORT_EXCEPTIONS
		}
	);
	return { side, version: uploadedVersion, docId, text: uploaded };
}

function engineSide(side: PreparedSide, label: FileLabel): EngineDiffSide {
	return { docId: side.docId, name: label.name, path: label.path };
}

/** The first refusal reason for either side, or `undefined` when both pass the ECUC gate. */
function firstGateReason(left: DiffSide, right: DiffSide): string | undefined {
	return gateReason(left.text(), left.uri.fsPath) ?? gateReason(right.text(), right.uri.fsPath);
}

/**
 * The diff-specific notice for a refresh whose side stopped being ECUC. The
 * gate copy belongs to the open command; here the panel stays on its last good
 * comparison, so the message says that and offers a reload.
 */
function staleSideNotice(left: DiffSide, right: DiffSide): string | undefined {
	const side = gateReason(left.text(), left.uri.fsPath)
		? left.uri
		: gateReason(right.text(), right.uri.fsPath)
			? right.uri
			: undefined;
	if (side === undefined) {
		return undefined;
	}
	return `"${fileName(side)}" is no longer an ECUC-Values document. The comparison stopped updating; the last good result stays visible. Reload the comparison after the file is ECUC again.`;
}

function shellHtml(panel: vscode.WebviewPanel, context: vscode.ExtensionContext): string {
	return diffShell({
		cspSource: panel.webview.cspSource || 'https://webview.test',
		scriptUri: webviewAsset(panel, context, 'diffViewer.js', 'https://webview.test/diffViewer.js'),
		styleUri: webviewAsset(panel, context, 'diffViewer.css', 'https://webview.test/diffViewer.css'),
		workerUri: webviewAsset(panel, context, 'monaco.worker.js', 'https://webview.test/monaco.worker.js'),
		nonce: randomBytes(16).toString('base64'),
	});
}

function webviewAsset(
	panel: vscode.WebviewPanel,
	context: vscode.ExtensionContext,
	file: string,
	fallback: string
): string {
	return typeof panel.webview.asWebviewUri === 'function'
		? panel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'dist', file)).toString()
		: fallback;
}

/** True once the panel is disposed or a newer refresh superseded this one. */
function isStale(disposed: boolean, generation: number, currentGeneration: number): boolean {
	return disposed || generation !== currentGeneration;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
/** What one side save did; only the failed outcomes are reported to the page. */
type DiffSaveOutcome = 'saved' | 'clean' | 'missing' | 'refused';
/**
 * Saves one compared side through VS Code's normal document save path.
 *
 * The host's `onDidSaveTextDocument` listeners own the dirty/copied marker
 * refresh, so nothing is cleared here: a refused or missing document keeps
 * every marker exactly as it was.
 */
export async function saveDiffDocument(uri: vscode.Uri): Promise<DiffSaveOutcome> {
	const document = vscode.workspace.textDocuments.find((open) => open.uri.toString() === uri.toString());
	if (document === undefined) {
		return 'missing';
	}
	if (!document.isDirty) {
		return 'clean';
	}
	return (await document.save()) ? 'saved' : 'refused';
}

/** Above this, VS Code cannot synchronize a text document; use the host buffer. */
export const DEFAULT_BUFFER_SIDE_LIMIT_BYTES = TEXT_DOCUMENT_SYNC_LIMIT_BYTES;

/** Small-file adapter: keeps every existing TextDocument behaviour. */
class TextDiffSide implements DiffSide {
	constructor(
		private readonly document: vscode.TextDocument,
		private readonly diskSize?: number
	) {}

	get uri(): vscode.Uri {
		return this.document.uri;
	}

	text(): string {
		return this.document.getText();
	}

	version(): number {
		return this.document.version;
	}

	dirty(): boolean {
		return this.document.isDirty;
	}

	sizeBytes(): number {
		return this.diskSize ?? Buffer.byteLength(this.document.getText(), 'utf8');
	}

	save(): Promise<DiffSaveOutcome> {
		return saveDiffDocument(this.document.uri);
	}

	async applyEdit(start: number, end: number, text: string): Promise<boolean> {
		const edit = new vscode.WorkspaceEdit();
		edit.replace(
			this.document.uri,
			new vscode.Range(this.document.positionAt(start), this.document.positionAt(end)),
			text
		);
		return vscode.workspace.applyEdit(edit);
	}

	async reload(): Promise<void> {
		// A text document already reflects the live buffer; VS Code owns disk reload.
	}

	async reveal(
		range: { start: number; end: number },
		viewColumn?: vscode.ViewColumn,
		mode?: 'replace' | 'beside'
	): Promise<void> {
		await revealRangeInTextEditor(this.document, range, { viewColumn, mode });
	}
}

/** Large-file adapter: a host-owned buffer, read and written with `workspace.fs`. */
class BufferDiffSide implements DiffSide {
	private disk?: { mtimeMs: number; size: number };

	private constructor(
		private readonly document: EcucDocument,
		private readonly revealTarget?: DiffPanelOptions['revealTarget']
	) {}

	static async open(
		uri: vscode.Uri,
		revealTarget?: DiffPanelOptions['revealTarget']
	): Promise<BufferDiffSide> {
		const token = new vscode.CancellationTokenSource().token;
		const side = new BufferDiffSide(await EcucDocument.open(uri, undefined, token), revealTarget);
		await side.rememberDisk();
		return side;
	}

	get uri(): vscode.Uri {
		return this.document.uri;
	}

	text(): string {
		return this.document.text;
	}

	version(): number {
		return this.document.version;
	}

	dirty(): boolean {
		return this.document.dirty;
	}

	sizeBytes(): number {
		return this.document.sizeBytes;
	}

	async save(): Promise<DiffSaveOutcome> {
		if (!this.document.dirty) {
			return 'clean';
		}
		const bytes = this.encode();
		if (bytes === undefined) {
			return 'refused';
		}
		return this.write(bytes);
	}

	private encode(): Uint8Array | undefined {
		const bytes = this.document.encode();
		if (bytes === undefined) {
			void vscode.window.showWarningMessage(
				`Cannot encode "${fileName(this.document.uri)}" as ${this.document.encoding.label}.`
			);
		}
		return bytes;
	}

	private async write(bytes: Uint8Array): Promise<DiffSaveOutcome> {
		try {
			if (!(await this.diskIsCurrent())) {
				return 'refused';
			}
			const version = this.document.version;
			await vscode.workspace.fs.writeFile(this.document.uri, bytes);
			if (this.document.version === version) {
				this.document.markSaved(bytes.length);
			}
			await this.rememberDisk();
			copyDirty.clear(this.document.uri);
			return 'saved';
		} catch {
			return 'refused';
		}
	}

	async applyEdit(start: number, end: number, text: string): Promise<boolean> {
		try {
			this.document.applyEdits([{ start, end, text }]);
			return true;
		} catch {
			return false;
		}
	}

	async reload(): Promise<void> {
		const bytes = await vscode.workspace.fs.readFile(this.document.uri);
		this.document.restore(decodeEcucBytes(bytes), detectEcucEncoding(bytes), bytes.length);
		await this.rememberDisk();
	}

	private async rememberDisk(): Promise<void> {
		const stat = await vscode.workspace.fs.stat(this.document.uri);
		this.disk = { mtimeMs: stat.mtime, size: stat.size };
	}

	/** TextDocument save refuses when the backing file changed under it; match that. */
	private async diskIsCurrent(): Promise<boolean> {
		if (this.disk === undefined) {
			return true;
		}
		const stat = await vscode.workspace.fs.stat(this.document.uri);
		return stat.mtime === this.disk.mtimeMs && stat.size === this.disk.size;
	}

	async reveal(
		range: { start: number; end: number },
		_viewColumn?: vscode.ViewColumn,
		_mode?: 'replace' | 'beside'
	): Promise<void> {
		if (this.revealTarget !== undefined) {
			await this.revealTarget(this.document.uri, range);
			return;
		}
		// No provider reference in this panel; open the custom editor without a
		// TextDocument. Callers that can select the node pass `revealTarget`.
		await vscode.commands.executeCommand('vscode.openWith', this.document.uri, VIEW_TYPE);
	}

	dispose(): void {
		this.document.dispose();
	}
}

function warnUnreadable(uri: vscode.Uri, error: unknown): void {
	void vscode.window.showWarningMessage(
		`Cannot read "${fileName(uri)}" for comparison: ${error instanceof Error ? error.message : String(error)}`
	);
}

/** Optional overrides for a compare that has no ordinary pair of file labels. */
interface DiffPanelOptions {
	/** Pane label for the left side, e.g. `<ref>:<path>` for a Git revision. */
	leftLabel?: FileLabel;
	/** Pane label for the right side. */
	rightLabel?: FileLabel;
	/** A side whose document is virtual and must never be saved. */
	readOnlySide?: 'left' | 'right';
	/** Above this many bytes a side is a host buffer instead of a TextDocument. */
	bufferSideLimitBytes?: number;
	/** Reveals a large side's range in the ECUC editor; supplied by the command layer. */
	revealTarget?: (uri: vscode.Uri, range: { start: number; end: number }) => Promise<void>;
}

interface DiffSnapshot {
	document: DiffDocument;
	active: boolean;
}

interface PreparedDiff {
	sides: { left: DiffSide; right: DiffSide };
	leftLabel: FileLabel;
	rightLabel: FileLabel;
	initial: { preparedLeft: PreparedSide; preparedRight: PreparedSide; current: DiffDocument };
}

export class DiffPanel {
	public static readonly viewType = 'vscode-arxml-scope.diff';
	private static readonly panels = new Map<vscode.WebviewPanel, DiffSnapshot>();
	/** Set once at activation so a large side can reveal nodes in the ECUC editor. */
	private static revealTarget: ((uri: vscode.Uri, range: { start: number; end: number }) => Promise<void>) | undefined;
	/** Host output channel sink; silent until activation wires it. */
	private static log: (line: string) => void = () => undefined;

	static setRevealTarget(
		revealTarget: (uri: vscode.Uri, range: { start: number; end: number }) => Promise<void>
	): void {
		DiffPanel.revealTarget = revealTarget;
	}

	static setLog(log: (line: string) => void): void {
		DiffPanel.log = log;
	}

	/** The document of the active diff panel, or the most recently updated one. */
	public static currentDocument(): DiffDocument | undefined {
		let fallback: DiffDocument | undefined;
		for (const snapshot of DiffPanel.panels.values()) {
			fallback = snapshot.document;
			if (snapshot.active) {
				return snapshot.document;
			}
		}
		return fallback;
	}

	private static paneLabels(
		leftUri: vscode.Uri,
		rightUri: vscode.Uri,
		options: DiffPanelOptions
	): { leftLabel: FileLabel; rightLabel: FileLabel } {
		return {
			leftLabel: options.leftLabel ?? label(leftUri),
			rightLabel: options.rightLabel ?? label(rightUri)
		};
	}

	/** Warns once for a large diff pair; true when the user chose Open Anyway. */
	private static async confirmDiffSize(left: DiffSide, right: DiffSide): Promise<boolean> {
		const sizeWarning = diffDecisionFor(left.sizeBytes(), right.sizeBytes());
		if (!sizeWarning.warning) {
			return true;
		}
		const choice = await vscode.window.showWarningMessage(
			sizeWarning.message,
			{
				modal: true,
				detail:
					'Open Anyway continues with the semantic diff. Nothing else opens automatically; validation and indexing keep their own limits.'
			},
			'Open Anyway',
			'Cancel'
		);
		return choice === 'Open Anyway';
	}

	private static async readDiffSides(
		leftUri: vscode.Uri,
		rightUri: vscode.Uri,
		options: DiffPanelOptions
	): Promise<{ left: DiffSide; right: DiffSide } | undefined> {
		const sides = await readBoth(
			leftUri,
			rightUri,
			options.bufferSideLimitBytes ?? DEFAULT_BUFFER_SIDE_LIMIT_BYTES,
			options.revealTarget
		);
		if (sides === undefined) {
			return undefined;
		}
		return refuseSides(sides);
	}

	/**
	 * Reads and validates both sides, then opens the read-only diff panel.
	 * Returns false (with one warning and no panel) when either side is refused.
	 */
	/**
	 * Reads and validates both sides, then opens the read-only diff panel.
	 * Returns false (with one warning and no panel) when either side is refused.
	 */
	private static async openPrepared(
		leftUri: vscode.Uri,
		rightUri: vscode.Uri,
		engine: CoreEngine,
		options: DiffPanelOptions
	): Promise<PreparedDiff | undefined> {
		const sides = await DiffPanel.readDiffSides(leftUri, rightUri, options);
		if (sides === undefined) {
			return undefined;
		}
		// Diff size is its own open-time decision. It warns once, above its own
		// per-side limit, and `Open Anyway` always continues. Cancel closes nothing
		// automatically, including the text editor.
		if (!(await DiffPanel.confirmDiffSize(sides.left, sides.right))) {
			disposeSides(sides);
			return undefined;
		}
		const { leftLabel, rightLabel } = DiffPanel.paneLabels(leftUri, rightUri, options);
		const initial = await firstDocument(engine, sides, leftLabel, rightLabel);
		if (initial === undefined) {
			disposeSides(sides);
			return undefined;
		}
		return { sides, leftLabel, rightLabel, initial };
	}

	public static async open(
		context: vscode.ExtensionContext,
		leftUri: vscode.Uri,
		rightUri: vscode.Uri,
		engine: CoreEngine,
		options: DiffPanelOptions = {}
	): Promise<boolean> {
		options = { ...options, revealTarget: options.revealTarget ?? DiffPanel.revealTarget };
		const prepared = await DiffPanel.openPrepared(leftUri, rightUri, engine, options);
		if (prepared === undefined) {
			return false;
		}
		const { leftLabel, rightLabel, initial, sides } = prepared;
		const readOnlySide = options.readOnlySide;
		const leftSide = sides.left;
		const rightSide = sides.right;
		const sideOf = (which: 'left' | 'right'): DiffSide => (which === 'left' ? leftSide : rightSide);
		const otherSide = (which: 'left' | 'right'): DiffSide =>
			which === 'left' ? rightSide : leftSide;
		let { preparedLeft, preparedRight, current } = initial;
		let semantic = semanticDefault();
		const panel = vscode.window.createWebviewPanel(
			DiffPanel.viewType,
			compareTitle(leftLabel, rightLabel),
			vscode.ViewColumn.Active,
			{
				enableScripts: true,
				retainContextWhenHidden: true,
				localResourceRoots: [context.extensionUri],
			}
		);
		const snapshot: DiffSnapshot = { document: current, active: true };
		DiffPanel.panels.set(panel, snapshot);
		panel.onDidChangeViewState(() => {
			snapshot.active = panel.active;
		});
		const disposables: vscode.Disposable[] = [];
		let disposed = false;
		let refreshTimer: ReturnType<typeof setTimeout> | undefined;
		let documentGeneration = 0;
		/** True when an engine document moved ahead of the last posted document payload. */
		let pendingEngineChange = false;
		let refreshQueue: Promise<void> = Promise.resolve();
		let mergeMode = false;
		/** The copy in flight: one clock, the row key the page shows as pending, and its request id. */
		let copyClock: CopyClock | undefined;
		let copyKey: string | undefined;
		let copySide: 'left' | 'right' | undefined;
		let copyRows = 0;
		let copyRequestId = 0;

		panel.webview.html = shellHtml(panel, context);

		const boot = watchBoot(() => {
			void vscode.window.showWarningMessage(
				`"${fileName(leftUri)}" and "${fileName(rightUri)}" compared, but the diff page did not start. Run "Developer: Open Webview Developer Tools" to see the error.`
			);
		}, BOOT_TIMEOUT_MS);

		const postError = async (message: string, action?: DiffNoticeAction): Promise<void> => {
			if (disposed) {
				return;
			}
			await panel.webview.postMessage({ type: 'error', message, action });
		};

		/** The label each side has right now: a dirty buffer carries the marker. */
		const labelsNow = (): [string, string] => [
			paneLabel(leftLabel.name, leftSide.dirty()),
			paneLabel(rightLabel.name, rightSide.dirty()),
		];

		/** The copied-but-unsaved rows each side currently owns. */
		const copyRowsNow = (): CopyDirtyRows => ({
			left: copyDirty.keys(leftUri),
			right: copyDirty.keys(rightUri),
		});

		/** Pushes the copied-row state; every page that shows a side reads the same rows. */
		const postCopyDirty = async (): Promise<void> => {
			if (disposed) {
				return;
			}
			await panel.webview.postMessage({ type: 'copyDirty', rows: copyRowsNow() });
		};

		const postSemanticSkip = async (): Promise<void> => {
			const reason = current.semanticLimitReason ?? undefined;
			await panel.webview.postMessage({
				type: 'semanticSkip',
				count: current.semanticSkipped,
				...(reason === undefined ? {} : { reason })
			});
		};

		const postDocument = async (): Promise<void> => {
			current = { ...current, labels: labelsNow() };
			snapshot.document = current;
			await panel.webview.postMessage({ type: 'document', document: current, semantic });
			await postSemanticSkip();
		};

		/** An edit or a save changes only the labels; the rows are untouched. */
		const postLabels = async (): Promise<void> => {
			if (disposed) {
				return;
			}
			const labels = labelsNow();
			current = { ...current, labels };
			snapshot.document = current;
			await panel.webview.postMessage({ type: 'labels', labels });
		};

		const clearRefreshTimer = (): void => {
			if (refreshTimer !== undefined) {
				clearTimeout(refreshTimer);
				refreshTimer = undefined;
			}
		};

		type SideName = 'left' | 'right';
		type SideRefresh = 'stale' | 'unchanged' | 'changed';

		const preparedFor = (which: SideName): PreparedSide =>
			which === 'left' ? preparedLeft : preparedRight;

		const storePrepared = (which: SideName, prepared: PreparedSide): void => {
			if (which === 'left') {
				preparedLeft = prepared;
			} else {
				preparedRight = prepared;
			}
		};

		/**
		 * Brings one engine document up to date. A normal edit is one incremental
		 * `updateDocument`; only a failed update or a whole-file reload reopens that
		 * side alone. The other side's engine document is never touched.
		 */
		const updatePreparedSide = async (
			which: SideName,
			generation: number,
			reloadFromDisk: boolean
		): Promise<SideRefresh> => {
			if (isStale(disposed, generation, documentGeneration)) {
				return 'stale';
			}
			const side = sideOf(which);
			const prepared = preparedFor(which);
			const text = side.text();
			const version = side.version();
			if (text === prepared.text) {
				if (version !== prepared.version) {
					storePrepared(which, { ...prepared, version });
				}
				return isStale(disposed, generation, documentGeneration) ? 'stale' : 'unchanged';
			}
			const started = performance.now();
			const edit = deriveTextEdit(prepared.text, text);
			const reopenForReload =
				reloadFromDisk && edit !== undefined && isFullReloadReplacement(prepared.text, text, edit);
			let outcome: 'updated' | 'reopened' = 'reopened';
			let reparse: 'full' | 'local' | undefined;
			let reparseReason: string | undefined;
			if (edit !== undefined && !reopenForReload) {
				try {
					const patch = await engine.updateDocument(prepared.docId, [edit]);
					if (patch === undefined) {
						outcome = 'reopened';
					} else {
						outcome = 'updated';
						reparse = patch.reparse;
						reparseReason = patch.reparseReason;
					}
				} catch {
					outcome = 'reopened';
				}
			}
			const elapsed = Math.round(performance.now() - started);
			pendingEngineChange = true;
			if (outcome === 'updated') {
				// The engine holds the new text; keep its snapshot current even when a
				// newer refresh made this pass stale, or the next diff would desync.
				storePrepared(which, { ...prepared, text, version });
				DiffPanel.log(
					`[diff] ${fileName(side.uri)} refresh update ${elapsed}ms` +
						(reparse === 'full' ? ` reparse full (${reparseReason ?? 'unknown'})` : '')
				);
				return isStale(disposed, generation, documentGeneration) ? 'stale' : 'changed';
			}
			if (isStale(disposed, generation, documentGeneration)) {
				return 'stale';
			}
			const replacement = await prepareSide(engine, side);
			if (isStale(disposed, generation, documentGeneration)) {
				void engine.closeDocument(replacement.docId);
				return 'stale';
			}
			const previousDocId = prepared.docId;
			storePrepared(which, replacement);
			void engine.closeDocument(previousDocId);
			DiffPanel.log(
				`[diff] ${fileName(side.uri)} refresh reopen ${elapsed}ms` +
					(reopenForReload ? ' (full reload)' : ' (update fallback)')
			);
			return 'changed';
		};

		/** Posts only when no newer refresh started while the diff was built. */
		const postDocumentIfFresh = async (generation: number): Promise<boolean> => {
			if (isStale(disposed, generation, documentGeneration)) {
				return false;
			}
			await postDocument();
			pendingEngineChange = false;
			return true;
		};

		const reloadSides = async (reloadFromDisk: boolean): Promise<void> => {
			if (!reloadFromDisk) {
				return;
			}
			await leftSide.reload();
			await rightSide.reload();
		};

		/** Posts the stale-side notice; true when the last good comparison stays. */
		const postStaleSide = async (): Promise<boolean> => {
			const why = staleSideNotice(leftSide, rightSide);
			if (why === undefined) {
				return false;
			}
			// Keep the last good document: the page still shows a useful
			// comparison and the notice explains why it stopped updating.
			await postError(why, { kind: 'reload', label: 'Reload comparison' });
			return true;
		};

		const refreshDocuments = async (
			generation: number,
			reloadFromDisk: boolean,
			forceDocument: boolean
		): Promise<void> => {
			if (isStale(disposed, generation, documentGeneration)) {
				return;
			}
			await reloadSides(reloadFromDisk);
			if (isStale(disposed, generation, documentGeneration)) {
				return;
			}
			if (await postStaleSide()) {
				return;
			}
			const started = performance.now();
			const left = await updatePreparedSide('left', generation, reloadFromDisk);
			if (left === 'stale') {
				return;
			}
			const right = await updatePreparedSide('right', generation, reloadFromDisk);
			if (right === 'stale') {
				return;
			}
			if (!pendingEngineChange && !forceDocument) {
				await postLabels();
				return;
			}
			current = await engine.computeDiff(
				engineSide(preparedLeft, leftLabel),
				engineSide(preparedRight, rightLabel),
				{ semanticMatching: semantic }
			);
			DiffPanel.log(`[diff] refresh ${Math.round(performance.now() - started)}ms`);
			await postDocumentIfFresh(generation);
		};

		const reportRefreshFailure = async (generation: number, error: unknown): Promise<void> => {
			if (isStale(disposed, generation, documentGeneration)) {
				return;
			}
			await postError(`The comparison could not be refreshed: ${errorMessage(error)}`);
		};

		const refreshNow = async (reloadFromDisk = false, forceDocument = false): Promise<void> => {
			const generation = ++documentGeneration;
			const run = refreshQueue.then(async () => {
				try {
					await refreshDocuments(generation, reloadFromDisk, forceDocument);
				} catch (error) {
					await reportRefreshFailure(generation, error);
				}
			});
			refreshQueue = run.catch(() => undefined);
			await run;
		};

		const postMatchModeState = async (value: boolean): Promise<void> => {
			await panel.webview.postMessage({ type: 'matchModeState', semantic: value });
		};

		const preparedSidesStale = (): boolean => {
			return leftSide.version() !== preparedLeft.version || rightSide.version() !== preparedRight.version;
		};

		const fullRefresh = async (reloadFromDisk = false, forceDocument = false): Promise<void> => {
			clearRefreshTimer();
			await refreshNow(reloadFromDisk, forceDocument);
		};

		const switchMatchMode = async (next: boolean, generation: number): Promise<void> => {
			if (isStale(disposed, generation, documentGeneration)) {
				return;
			}
			if (preparedSidesStale()) {
				await fullRefresh(false, true);
				return;
			}
			current = await engine.computeDiff(
				engineSide(preparedLeft, leftLabel),
				engineSide(preparedRight, rightLabel),
				{ semanticMatching: next }
			);
			await postDocument();
		};

		const restoreMatchMode = async (
			previous: boolean,
			generation: number,
			error: unknown
		): Promise<void> => {
			if (isStale(disposed, generation, documentGeneration)) {
				return;
			}
			semantic = previous;
			await postMatchModeState(previous);
			await postError(`The comparison mode could not be switched: ${errorMessage(error)}`);
		};

		/**
		 * Switches the matching mode without re-scanning. The prepared sides are
		 * reused only while both documents still have the version they were built
		 * from; an edit that beats the debounce falls back to a full refresh.
		 */
		const applyMatchMode = async (next: boolean): Promise<void> => {
			if (disposed) {
				return;
			}
			if (semantic === next) {
				// A duplicate request still clears the page's pending state.
				await postMatchModeState(semantic);
				return;
			}
			const previous = semantic;
			semantic = next;
			const generation = ++documentGeneration;
			try {
				await switchMatchMode(next, generation);
			} catch (error) {
				await restoreMatchMode(previous, generation, error);
			}
		};

		const scheduleRefresh = (): void => {
			if (refreshTimer !== undefined) {
				clearTimeout(refreshTimer);
			}
			refreshTimer = setTimeout(() => {
				refreshTimer = undefined;
				void refreshNow();
			}, REFRESH_DEBOUNCE_MS);
		};

		const cellForReveal = (side: 'left' | 'right', key: string): DiffCell | undefined => {
			const row = current.rows.find((candidate) => candidate.key === key);
			if (row === undefined) {
				return undefined;
			}
			return side === 'left' ? row.left : row.right;
		};

		const revealCell = async (side: 'left' | 'right', range: DiffCell['range']): Promise<void> => {
			if (disposed) {
				return;
			}
			// `beside` is forced: the diff tab must survive even when the user's
			// revealMode is `replace`. A large side opens in the custom editor.
			await sideOf(side).reveal(range, panel.viewColumn, 'beside');
		};

		const reveal = async (side: 'left' | 'right', key: string): Promise<void> => {
			const cell = cellForReveal(side, key);
			if (!cell) {
				return;
			}
			try {
				await revealCell(side, cell.range);
			} catch (error) {
				await postError(`Could not open the ${side} source: ${errorMessage(error)}`);
			}
		};

		const onReady = (): void => {
			boot.settle();
			void postDocument();
			void postCopyDirty();
			void panel.webview.postMessage({ type: 'mergeMode', enabled: mergeMode });
		};

		/** One cell of a row by side. */
		const cellOn = (row: { left?: DiffCell; right?: DiffCell }, side: 'left' | 'right') => (side === 'left' ? row.left : row.right);

		const otherSideOf = (side: 'left' | 'right'): 'left' | 'right' => (side === 'left' ? 'right' : 'left');

		/** Where a directional sibling scan ends. */
		const scanStop = (step: 1 | -1): number => (step > 0 ? current.rows.length : -1);

		/** The nearest sibling with a cell on `side`, searching one direction. */
		const nearestSibling = (
			rowIndex: number,
			side: 'left' | 'right',
			step: 1 | -1
		): DiffCell | undefined => {
			const row = current.rows[rowIndex];
			for (let index = rowIndex + step; index !== scanStop(step); index += step) {
				const candidate = current.rows[index];
				if (candidate.parentKey !== row.parentKey) {
					continue;
				}
				const cell = cellOn(candidate, side);
				if (cell !== undefined) {
					return cell;
				}
			}
			return undefined;
		};

		const siblingAnchor = (
			rowIndex: number,
			side: 'left' | 'right'
		): { after?: { start: number; end: number }; before?: { start: number; end: number } } => ({
			after: nearestSibling(rowIndex, side, -1)?.range,
			before: nearestSibling(rowIndex, side, 1)?.range
		});

		/** True when the panel reloaded the comparison; false when the user cancelled. */
		const askReload = async (): Promise<boolean> => {
			const answer = await vscode.window.showWarningMessage(
				'The comparison changed. Reload it?',
				{ modal: true },
				'Reload',
				'Cancel'
			);
			if (answer !== 'Reload') {
				return false;
			}
			await refreshNow();
			return true;
		};

		/** The change events the host caused itself, so a copy does not schedule a rebuild. */
		const refreshSkip = new Set<string>();

		/** Ends the copy's clock when the page painted it, and logs the split. */
		const finishCopyTiming = (requestId: number): void => {
			if (copyClock === undefined || requestId !== copyRequestId) {
				return;
			}
			copyClock.lap('paint');
			logCopyTiming(copyClock.finish(copyRows));
			copyClock = undefined;
		};

		/** One refused copy: say why, and let the page drop its pending marker now. */
		const refuseCopy = async (
			side: 'left' | 'right',
			key: string,
			message: string,
			action?: DiffNoticeAction
		): Promise<void> => {
			await postError(message, action);
			await panel.webview.postMessage({
				type: 'copyResult',
				ok: false,
				side,
				key,
				requestId: copyRequestId,
			});
		};

		const refuseActiveCopy = (message: string, action?: DiffNoticeAction): Promise<void> =>
			refuseCopy(copySide ?? 'left', copyKey ?? '', message, action);

		/**
		 * Remembers one applied copy and answers the page. `side` is the edited
		 * (destination) side; the rows come from the patched document, so a
		 * synthesized ancestor chain is marked with the element it was created for.
		 */
		const recordCopied = async (
			side: 'left' | 'right',
			plan: { start: number; end: number; text: string }
		): Promise<void> => {
			const targetUri = side === 'left' ? leftUri : rightUri;
			const version = side === 'left' ? preparedLeft.version : preparedRight.version;
			const span = { start: plan.start, end: plan.start + plan.text.length };
			const keys = copiedRowKeys(current.rows, side, span);
			copyRows = keys.length;
			copyDirty.record(targetUri, {
				keys,
				start: span.start,
				end: span.end,
				version,
			});
			await postCopyDirty();
			await panel.webview.postMessage({
				type: 'copyResult',
				ok: true,
				side: otherSideOf(side),
				key: copyKey ?? '',
				requestId: copyRequestId,
			});
			copyClock?.lap('post');
		};

		/** Applies a patch answer; false when the engine refused and a rebuild follows. */
		const applyPatchAnswer = async (result: EngineDiffPatchResult): Promise<boolean> => {
			if (result.patch === undefined) {
				await postError(`The comparison was rebuilt after this copy (${result.reason ?? 'unknown'}).`);
				return false;
			}
			current = applyDiffPatch(current, result.patch);
			snapshot.document = current;
			await panel.webview.postMessage({ type: 'documentPatch', patch: result.patch });
			await postSemanticSkip();
			return true;
		};

		/**
		 * One copy reaches the engine as the same edit it applied: `doc.update` moves
		 * the engine text, `diff.patch` answers with the changed rows. A refusal falls
		 * back to the debounced rebuild with a notice.
		 */
		const patchAfterCopy = async (
			side: 'left' | 'right',
			plan: { start: number; end: number; text: string }
		): Promise<void> => {
			const prepared = side === 'left' ? preparedLeft : preparedRight;
			const nextText =
				prepared.text.slice(0, plan.start) + plan.text + prepared.text.slice(plan.end);
			try {
				await engine.updateDocument(prepared.docId, [{ start: plan.start, end: plan.end, text: plan.text }]);
				storePrepared(side, { ...prepared, text: nextText });
				pendingEngineChange = true;
				const result = await engine.patchDiff(
					engineSide(preparedLeft, leftLabel),
					engineSide(preparedRight, rightLabel),
					{ side, start: plan.start, end: plan.end, text: plan.text }
				);
				copyClock?.lap('patch');
				if (await applyPatchAnswer(result)) {
					pendingEngineChange = false;
					await recordCopied(side, plan);
					return;
				}
			} catch (error) {
				await postError(`The comparison was rebuilt after this copy: ${errorMessage(error)}`);
			}
			await refreshNow();
			copyClock?.lap('patch');
			await recordCopied(side, plan);
		};

		/** Applies one planned span as a single edit on the chosen side. */
		const applyPlan = async (
			doc: DiffSide,
			plan: { start: number; end: number; text: string }
		): Promise<void> => {
			const side: 'left' | 'right' = doc.uri.toString() === leftUri.toString() ? 'left' : 'right';
			refreshSkip.add(doc.uri.toString());
			if (!(await doc.applyEdit(plan.start, plan.end, plan.text))) {
				refreshSkip.delete(doc.uri.toString());
				await refuseActiveCopy('VS Code refused the copy');
				return;
			}
			// The panel's snapshot now reflects the edit it made.
			copyClock?.lap('apply');
			if (side === 'left') {
				preparedLeft = { ...preparedLeft, version: doc.version() };
			} else {
				preparedRight = { ...preparedRight, version: doc.version() };
			}
			try {
				await patchAfterCopy(side, plan);
			} finally {
				// If the edit produced no change event, do not swallow the next one.
				refreshSkip.delete(doc.uri.toString());
			}
		};

		/** The snapshot is older than the documents: reload before touching either. */
		const snapshotIsStale = (side: 'left' | 'right', clickedDoc: DiffSide, otherDoc: DiffSide): boolean => {
			const clickedPrepared = side === 'left' ? preparedLeft : preparedRight;
			const otherPrepared = side === 'left' ? preparedRight : preparedLeft;
			return clickedPrepared.version !== clickedDoc.version() || otherPrepared.version !== otherDoc.version();
		};

		const locateCopy = (side: 'left' | 'right', key: string) => {
			const rowIndex = current.rows.findIndex((row) => row.key === key);
			if (rowIndex < 0) {
				return undefined;
			}
			const row = current.rows[rowIndex];
			const clickedCell = cellOn(row, side);
			const otherCell = cellOn(row, otherSideOf(side));
			if (clickedCell === undefined && otherCell === undefined) {
				return undefined;
			}
			return { rowIndex, clickedCell, otherCell };
		};

		const childKindOf = (kind: string): MissingAncestor['childKind'] => {
			if (kind === 'parameter') {
				return 'parameter';
			}
			return kind === 'reference' ? 'reference' : 'container';
		};

		/** The row indexes from a parent key up to the root, nearest first. */
		const parentChain = (key: string | null): number[] => {
			const chain: number[] = [];
			let cursor = key;
			while (cursor !== null) {
				const index = current.rows.findIndex((row) => row.key === cursor);
				if (index < 0) {
					return chain;
				}
				chain.push(index);
				cursor = current.rows[index].parentKey;
			}
			return chain;
		};

		const hasTargetCell = (row: { left?: DiffCell; right?: DiffCell }, side: 'left' | 'right'): boolean =>
			cellOn(row, otherSideOf(side)) !== undefined;

		/** True when the row's parent container exists only on the source side. */
		const parentMissing = (rowIndex: number, side: 'left' | 'right'): boolean => {
			const parentKey = current.rows[rowIndex].parentKey;
			if (parentKey === null) {
				return false;
			}
			const parent = current.rows.find((candidate) => candidate.key === parentKey);
			return parent === undefined || cellOn(parent, otherSideOf(side)) === undefined;
		};

		const missingAncestor = (
			row: { left?: DiffCell; right?: DiffCell },
			side: 'left' | 'right',
			childKind: MissingAncestor['childKind']
		): MissingAncestor | undefined => {
			const cell = cellOn(row, side);
			if (cell === undefined || cell.definitionDest === undefined) {
				// No DEST to copy: refuse instead of inventing one in the user's file.
				return undefined;
			}
			return {
				shortName: cell.shortName ?? cell.label,
				definitionRef: cell.definitionRef,
				definitionDest: cell.definitionDest,
				childKind
			};
		};

		/**
		 * The missing containers between a row and the nearest ancestor the target has.
		 * `undefined` when the chain reaches a module the target does not have.
		 */
		const ancestorChain = (
			parentKey: string | null,
			sourceSide: 'left' | 'right',
			childKind: MissingAncestor['childKind']
		): { ancestors: MissingAncestor[]; anchorParent: number } | undefined => {
			const ancestors: MissingAncestor[] = [];
			let kind = childKind;
			for (const index of parentChain(parentKey)) {
				const parent = current.rows[index];
				if (hasTargetCell(parent, sourceSide)) {
					return { ancestors, anchorParent: index };
				}
				const ancestor = missingAncestor(parent, sourceSide, kind);
				if (ancestor === undefined) {
					return undefined;
				}
				ancestors.push(ancestor);
				kind = 'container';
			}
			return undefined;
		};

		/** A module copy may not create a second module with the same short name. */
		const moduleCollision = (side: 'left' | 'right', rowIndex: number): boolean => {
			const row = current.rows[rowIndex];
			if (row.kind !== 'module') {
				return false;
			}
			const name = cellOn(row, side)?.shortName;
			if (name === undefined) {
				return false;
			}
			const targetSide = otherSideOf(side);
			return current.rows.some(
				(candidate) =>
					candidate !== row &&
					candidate.kind === 'module' &&
					cellOn(candidate, targetSide)?.shortName === name
			);
		};

		/** The engine document id for a pane. */
		const docIdFor = (which: 'left' | 'right'): number =>
			which === 'left' ? preparedLeft.docId : preparedRight.docId;

		/** Asks the engine for one copy span, reporting a refusal in the panel. */
		const requestCopyPlan = async (
			request: EngineCopyRequest
		): Promise<{ start: number; end: number; text: string } | undefined> => {
			if (engine.planCopy === undefined) {
				await refuseActiveCopy('this engine cannot plan a copy');
				return undefined;
			}
			const plan = await engine.planCopy(request);
			copyClock?.lap('plan');
			if (!plan.ok) {
				await refuseActiveCopy(plan.reason);
				return undefined;
			}
			return plan.span;
		};

		/** The last module row on the chain to the root: the outermost ancestor. */
		const outermostModuleRow = (parentKey: string | null): DiffRow | undefined => {
			let moduleRow: DiffRow | undefined;
			for (const index of parentChain(parentKey)) {
				const row = current.rows[index];
				if (row.kind === 'module') {
					moduleRow = row;
				}
			}
			return moduleRow;
		};

		/** The name the user reads for a module cell, with its definition ref when it has one. */
		const moduleLabel = (cell: DiffCell | undefined): string => {
			const shortName = cellName(cell);
			if (shortName === undefined) {
				return 'the module';
			}
			return `"${shortName}"${refSuffix(cell)}`;
		};

		const cellName = (cell: DiffCell | undefined): string | undefined => {
			if (cell === undefined) {
				return undefined;
			}
			return cell.shortName ?? cell.label;
		};

		const refSuffix = (cell: DiffCell | undefined): string => {
			const ref = cell?.definitionRef;
			return ref ? ` (${ref})` : '';
		};

		/** The module row at the top of a parent chain, and the name the user reads. */
		const moduleAtTop = (
			parentKey: string | null,
			sourceSide: 'left' | 'right'
		): { key: string; label: string } | undefined => {
			const moduleRow = outermostModuleRow(parentKey);
			if (moduleRow === undefined) {
				return undefined;
			}
			return { key: moduleRow.key, label: moduleLabel(cellOn(moduleRow, sourceSide)) };
		};

		/** Refuses a copy of a chain whose top module is missing on the target. */
		const refuseMissingChain = async (parentKey: string | null, side: 'left' | 'right'): Promise<void> => {
			const module = moduleAtTop(parentKey, side);
			const target = otherSideOf(side);
			const message = module === undefined
				? `The module is missing on the ${target}; copy its module row first.`
				: `Module ${module.label} is missing on the ${target}; copy its module row first.`;
			await refuseActiveCopy(
				message,
				module === undefined
					? undefined
					: { kind: 'reveal', label: 'Reveal module', side, key: module.key }
			);
		};

		/** Creates the missing ancestors around the copied element and inserts the chain. */
		const synthesizeInto = async (
			otherDoc: DiffSide,
			clickedCell: DiffCell,
			row: { parentKey: string | null; kind: string },
			side: 'left' | 'right'
		): Promise<boolean> => {
			const targetSide = otherSideOf(side);
			const chain = ancestorChain(row.parentKey, side, childKindOf(row.kind));
			if (chain === undefined) {
				await refuseMissingChain(row.parentKey, side);
				return true;
			}
			// The chain belongs *inside* the anchor parent: its last existing child is
			// the insertion point. Its siblings are a level too high.
			const parentKey = current.rows[chain.anchorParent].key;
			const childCells = current.rows
				.filter((candidate) => candidate.parentKey === parentKey)
				.map((candidate) => cellOn(candidate, targetSide))
				.filter((cell): cell is DiffCell => cell !== undefined);
			const anchor = childCells.at(-1);
			if (anchor === undefined) {
				await refuseActiveCopy('the target parent has no child to place this element next to');
				return true;
			}
			const span = await requestCopyPlan({
				kind: 'copy',
				targetDocId: docIdFor(targetSide),
				sourceDocId: docIdFor(side),
				source: clickedCell.range,
				anchorAfter: anchor.range,
				ancestors: chain.ancestors
			});
			if (span !== undefined) {
				await applyPlan(otherDoc, span);
			}
			return true;
		};

		const copyDelete = async (
			doc: DiffSide,
			cell: DiffCell,
			side: 'left' | 'right'
		): Promise<void> => {
			const span = await requestCopyPlan({
				kind: 'delete',
				targetDocId: docIdFor(otherSideOf(side)),
				target: cell.range
			});
			if (span !== undefined) {
				await applyPlan(doc, span);
			}
		};

		const copyInto = async (
			otherDoc: DiffSide,
			clickedCell: DiffCell,
			otherCell: DiffCell | undefined,
			rowIndex: number,
			side: 'left' | 'right'
		): Promise<void> => {
			const target = otherCell?.range;
			const anchors: { after?: { start: number; end: number }; before?: { start: number; end: number } } =
				target === undefined ? siblingAnchor(rowIndex, otherSideOf(side)) : {};
			const span = await requestCopyPlan({
				kind: 'copy',
				targetDocId: docIdFor(otherSideOf(side)),
				sourceDocId: docIdFor(side),
				source: clickedCell.range,
				target,
				anchorAfter: anchors.after,
				anchorBefore: anchors.before
			});
			if (span !== undefined) {
				await applyPlan(otherDoc, span);
			}
		};

		/**
		 * One copy. `side` is where the click happened: that side's element moves to the
		 * other side. A click on the empty side deletes the element from the side that has
		 * it, which is how an added or removed row is resolved.
		 */
		let copyInFlight = false;

		const copyRefusal = (side: 'left' | 'right'): string | undefined => {
			if (otherSideOf(side) === readOnlySide) {
				return 'the Git revision side is read-only';
			}
			if (copyInFlight) {
				return 'another copy is still running';
			}
			return undefined;
		};

		const copyRow = async (side: 'left' | 'right', key: string): Promise<void> => {
			if (!mergeMode) {
				return;
			}
			const refusal = copyRefusal(side);
			if (refusal !== undefined) {
				await refuseCopy(side, key, refusal);
				return;
			}
			const located = locateCopy(side, key);
			if (located === undefined) {
				await refuseCopy(side, key, 'that row is no longer in the comparison');
				return;
			}
			copyInFlight = true;
			copyClock = new CopyClock();
			copyKey = key;
			copySide = side;
			copyRows = 0;
			copyRequestId += 1;
			try {
				await runCopy(side, located);
			} finally {
				copyInFlight = false;
			}
		};

		const runCopy = async (
			side: 'left' | 'right',
			located: { rowIndex: number; clickedCell?: DiffCell; otherCell?: DiffCell }
		): Promise<void> => {
			const clickedDoc = sideOf(side);
			const otherDoc = otherSide(side);
			if (snapshotIsStale(side, clickedDoc, otherDoc)) {
				if (!(await askReload())) {
					await refuseActiveCopy('the comparison changed; reload and try again');
				}
				return;
			}
			await applyLocatedCopy(side, located, otherDoc);
		};

		const applyLocatedCopy = async (
			side: 'left' | 'right',
			located: { rowIndex: number; clickedCell?: DiffCell; otherCell?: DiffCell },
			otherDoc: DiffSide
		): Promise<void> => {
			if (located.clickedCell === undefined) {
				if (located.otherCell !== undefined) {
					await copyDelete(otherDoc, located.otherCell, side);
				}
				return;
			}
			if (moduleCollision(side, located.rowIndex)) {
				await refuseActiveCopy('that module already exists on the target side');
				return;
			}
			await placeCopy(otherDoc, side, located.rowIndex, located.clickedCell, located.otherCell);
		};

		/** A copy whose parent is missing on the target synthesizes the chain first. */
		const placeCopy = async (
			otherDoc: DiffSide,
			side: 'left' | 'right',
			rowIndex: number,
			clickedCell: DiffCell,
			otherCell: DiffCell | undefined
		): Promise<void> => {
			if (parentMissing(rowIndex, side)) {
				await synthesizeInto(otherDoc, clickedCell, current.rows[rowIndex], side);
				return;
			}
			await copyInto(otherDoc, clickedCell, otherCell, rowIndex, side);
		};

		const onMatchMode = (value: unknown): void => {
			if (typeof value === 'boolean') {
				void applyMatchMode(value);
			}
		};

		/** Merge mode and copy intents; false when the message is not one of them. */
		const handleMergeProtocol = (message: DiffWebviewToProvider): boolean => {
			if (message.type === 'mergeMode') {
				mergeMode = message.enabled === true;
				return true;
			}
			if (message.type === 'copy') {
				void copyRow(message.side, message.key);
				return true;
			}
			if (message.type === 'painted') {
				finishCopyTiming(message.requestId);
				return true;
			}
			return false;
		};

		const handleSessionMessage = (message: DiffWebviewToProvider): boolean => {
			if (message.type === 'ready') {
				onReady();
				return true;
			}
			if (message.type === 'reload') {
				void refreshNow(true);
				return true;
			}
			return handleQueryMessage(message);
		};

		const handleQueryMessage = (message: DiffWebviewToProvider): boolean => {
			if (message.type === 'matchMode') {
				onMatchMode(message.semantic);
				return true;
			}
			if (message.type === 'find') {
				void handleFind(message);
				return true;
			}
			return false;
		};

		/** Reports a save the host refused or could not find open. */
		const reportSaveOutcome = async (uri: vscode.Uri, outcome: DiffSaveOutcome): Promise<void> => {
			if (outcome === 'missing') {
				await postError(`"${fileName(uri)}" is not open; reopen it and try again.`);
				return;
			}
			if (outcome === 'refused') {
				await postError(`"${fileName(uri)}" could not be saved.`);
			}
		};

		const sideName = (side: 'left' | 'right'): string => (side === 'left' ? leftLabel : rightLabel).name;
		const sideUri = (side: 'left' | 'right'): vscode.Uri => (side === 'left' ? leftUri : rightUri);

		/** Saves one side; a failure keeps the markers and reaches the page's error notice. */
		const handleSave = async (side: 'left' | 'right'): Promise<void> => {
			if (side === readOnlySide) {
				await postError(`"${sideName(side)}" is a read-only Git revision and cannot be saved.`);
				return;
			}
			const uri = sideUri(side);
			try {
				const outcome = await sideOf(side).save();
				await reportSaveOutcome(uri, outcome);
				if (outcome === 'saved') {
					await postLabels();
				}
			} catch (error) {
				await postError(`"${fileName(uri)}" could not be saved: ${errorMessage(error)}`);
			}
		};
		const handleFind = async (message: Extract<DiffWebviewToProvider, { type: 'find' }>): Promise<void> => {
			const empty = { matches: [], total: 0, limited: false };
			if (engine.searchDiff === undefined) {
				await panel.webview.postMessage({
					type: 'findResult',
					requestId: message.requestId,
					result: empty,
					error: 'Search is unavailable in this engine'
				});
				return;
			}
			try {
				const result = await engine.searchDiff(
					engineSide(preparedLeft, leftLabel),
					engineSide(preparedRight, rightLabel),
					message.query,
					message.options,
					message.changesOnly
				);
				await panel.webview.postMessage({ type: 'findResult', requestId: message.requestId, result });
			} catch (error) {
				await panel.webview.postMessage({
					type: 'findResult',
					requestId: message.requestId,
					result: empty,
					error: errorMessage(error)
				});
			}
		};

		const handleRowAction = (message: DiffWebviewToProvider): void => {
			if (message.type === 'save') {
				void handleSave(message.side);
				return;
			}
			if (message.type === 'reveal') {
				void reveal(message.side, message.key);
			}
		};

		const handleMessage = (message: DiffWebviewToProvider): void => {
			if (handleSessionMessage(message) || handleMergeProtocol(message)) {
				return;
			}
			handleRowAction(message);
		};

		disposables.push(
			copyDirty.onDidChange((changed) => {
				if (changed === leftUri.toString() || changed === rightUri.toString()) {
					void postCopyDirty();
				}
			})
		);

		disposables.push(
			vscode.workspace.onDidChangeTextDocument((event) => {
				const changed = event.document.uri.toString();
				if (changed !== leftUri.toString() && changed !== rightUri.toString()) {
					return;
				}
				void postLabels();
				if (refreshSkip.delete(changed)) {
					return;
				}
				scheduleRefresh();
			})
		);

		disposables.push(
			vscode.workspace.onDidSaveTextDocument((saved) => {
				const uri = saved.uri.toString();
				if (uri === leftUri.toString() || uri === rightUri.toString()) {
					void postLabels();
				}
			})
		);

		disposables.push(
			panel.webview.onDidReceiveMessage((raw: unknown) => {
				if (!isDiffWebviewMessage(raw)) {
					return;
				}
				handleMessage(raw);
			})
		);

		panel.onDidDispose(() => {
			disposed = true;
			DiffPanel.panels.delete(panel);
			boot.dispose();
			clearRefreshTimer();
			void engine.closeDocument(preparedLeft.docId);
			void engine.closeDocument(preparedRight.docId);
			leftSide.dispose?.();
			rightSide.dispose?.();
			for (const disposable of disposables) {
				disposable.dispose();
			}
		});

		return true;
	}

}

/** Opens a side as a text document; an unreadable file is warned about, not thrown. */
async function readDocument(uri: vscode.Uri): Promise<vscode.TextDocument | undefined> {
	try {
		return await vscode.workspace.openTextDocument(uri);
	} catch (error) {
		void vscode.window.showWarningMessage(
			`Cannot read "${fileName(uri)}" for comparison: ${error instanceof Error ? error.message : String(error)}`
		);
		return undefined;
	}
}
