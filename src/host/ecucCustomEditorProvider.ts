/**
 * The ECUC custom editor.
 *
 * The editor owns its text: `openCustomDocument` reads and decodes the file with
 * `workspace.fs`, `resolveCustomEditor` renders one panel, and every accepted
 * page edit is applied to the `EcucDocument` buffer before the engine and rows
 * are told about it. Save, revert, backup and dirty state are the custom
 * document's own hooks, so no sibling `TextDocument` is involved at any size.
 */
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { isArxmlPath, isEcucValues } from '../core/ecuc/detect';
import { EcucDocumentModel, ReferenceNode, SortMode } from '../core/ecuc/model';
import { SORT_EXCEPTIONS } from '../core/ecuc/order';
import { scanEcucValues } from '../core/ecuc/scanner';
import type { ConditionEntry } from '../core/ecuc/conditionEntry';
import { ConditionValue } from '../core/ecuc/syscond';
import { ConditionValueStore, parseConditionEntries } from './conditionValues';
import { buildRows, RowBuildOptions } from '../core/ecuc/renderRows';
import { buildNodeIndex } from '../core/ecuc/nodeId';
import type { NodeEntry } from '../core/ecuc/nodeId';
import { buildEdit, buildFieldEdit, resolveEdit, type EditPlan } from './ecucEdit';
import {
	duplicateNameRefusal,
	planDelete,
	planDuplicate,
	planStructureEdit,
} from './ecucStructureEdit';
import type { StructureEditRecord } from './ecucStructureEdit';
import {
	EcucDocument,
	TEXT_DOCUMENT_SYNC_LIMIT_BYTES,
	decodeEcucBytes,
	detectEcucEncoding,
	writeEcucBackup,
	type EcucTextEdit,
} from './ecucDocument';
import type { DetectedEncoding } from '../core/text/encoding';
import { LineIndex } from '../core/text/offsets';
import type { CoreEngine, EngineEditPlan, EngineEditRequest, EngineQuarantine, EngineRowChunk, EngineRowOptions, EngineRowPatch } from './engine/coreEngine';
import { isParameterValuePatch } from './engine/coreEngine';
import { followReference, nodeIdForRange, revealRangeInTextEditor } from './navigation';
import { watchBootPhases, type BootPhases } from './bootWatchdog';
import type { BootWatchdog } from './bootWatchdog';
import { editorShell } from './webviewShell';
import { editorMessageType, documentHeader, ROW_BATCH } from '../webviewProtocol';
import type { EditorWebviewToProvider, MonacoSettings } from '../webviewProtocol';
import type { FindOptions, FindResult, ReplaceResult } from '../core/searchModel';
import type { DefinitionInfo, IndexElement, IndexReference } from '../core/index/indexModel';
import type { ElementResolution } from '../core/index/workspaceView';
import { copyDirty } from './copyDirty';

export const VIEW_TYPE = 'vscode-arxml-scope.ecucEditor';

/** The cross-file details for one selected node, as posted in a `details` message. */
export interface DefinitionDetails {
	definition?: DefinitionInfo;
	definitionCount?: number;
}

/**
 * The index surface the provider needs. `IndexService` implements it; the
 * provider stays independent of the host service's lifecycle. Every answer is
 * engine-backed: rows arriving from `doc.rows` carry their own definition data.
 */
export interface DefinitionSource {
	subscribe(listener: () => void): { dispose(): void };
	/** Navigation through the engine workspace index. */
	resolveTargetAsync?(
		targetPath: string,
		targetDest?: string,
		sourceFile?: string
	): Promise<ElementResolution>;
	referencesForAsync?(target: IndexElement): Promise<IndexReference[]>;
	/** Tracks an explicitly opened ECUC buffer, bypassing the discovery size cap. */
	registerOpenDocument?(uri: vscode.Uri, text: () => string): vscode.Disposable;
	/** Recomputes only the current node's cross-file details from the index. */
	definitionDetailsAsync?(definitionRef: string): Promise<DefinitionDetails>;
}

/** How long a panel may take to start its script before the host warns. */
const BOOT_TIMEOUT_MS = 10_000;
/** How long the editor may take to become ready once the script started. */
const READY_TIMEOUT_MS = 30_000;
/** The longest the page may take to submit and acknowledge its pending edits. */
const FLUSH_TIMEOUT_MS = 2_000;
/** Per-session returned find answers kept until the document version moves. */
const FIND_CACHE_LIMIT = 32;

function findCacheKey(query: string, options: FindOptions): string {
	return `${options.caseSensitive ? 1 : 0}${options.wholeWord ? 1 : 0}${options.regex ? 1 : 0}|${query}`;
}

/** The field a `type: 'edit'` message targets; absent means the parameter `<VALUE>`. */
type EditField = 'value' | 'shortName' | 'definitionRef';

/** One accepted change, stamped with the document version it produced. */
interface EditGroup {
	forward: readonly EcucTextEdit[];
	backward: readonly EcucTextEdit[];
	version: number;
	undoneVersion?: number;
}

/** The host outcome for one optimistic edit. */
interface EditOutcome {
	ok: boolean;
	reason?: string;
	/** The edited node's id after the write, when the host can prove it changed. */
	nextNodeId?: string;
}

const EDIT_FIELDS: readonly EditField[] = ['value', 'shortName', 'definitionRef'];

/** The per-panel state one page message may read or update. */
interface EditorSession {
	document: EcucDocument;
	panel: vscode.WebviewPanel;
	key: string;
	boot: BootPhases;
	bootStart: number;
	model(): ReturnType<typeof scanEcucValues>;
	push(): void;
	/** Re-scans the buffer and pushes the full row store. */
	rescan(): void;
	/** The engine document handle, once it is open; absent until then or without an engine. */
	engineDocId?: number;
	/** Row batches currently streaming to the page; find answers are partial while nonzero. */
	rowsInFlight: number;
	/** Revision-keyed host search answers for this session; dropped when document.version moves. */
	findCache: { revision: number; entries: Map<string, FindResult> };
	/** The in-flight open; find/replace wait for it instead of racing the first paint. */
	engineOpening?: Promise<void>;
	/** True after a crash quarantined this document; the Reload action clears it. */
	quarantined: boolean;
	/** True once the panel or document disposed; the borrowed engine id must be released once. */
	released: boolean;
	/** True when the engine moved the text but the TypeScript model has not caught up. */
	state: { stale: boolean };
	/** True when the last applied change cannot alter the file's index projection. Starts false. */
	indexStable: boolean;
	/** True once a full-reparse reason was written to the boot log for this document. */
	reparseLogged: boolean;
	/** True when the page mounted and is listening. */
	ready: boolean;
	/** Serializes host writes for this document so acknowledgements cannot race. */
	editChain: Promise<void>;
	/** Pending save-flush handshakes, keyed by request id. */
	flushes: Map<number, () => void>;
	flushSequence: number;
	/** Re-registers the watcher and index entry after Save As moves the identity. */
	rebind(): void;
	/** Monotonic request id so late detail lookups cannot post over newer state. */
	detailsRequest: number;
	/** Identity of the details last posted (or covered by the posted rows). */
	lastDetailsKey?: string;
}

/** A reference chosen in the Quick Pick; the target opens on demand. */
interface PickedReference {
	reference: IndexReference;
}

/** A resolved `referencesFor`, or `undefined` when the workspace index is absent. */
type ReferenceLookup = (target: IndexElement) => Promise<IndexReference[]>;

type NavigationMessage = Extract<EditorWebviewToProvider, { type: 'reveal' | 'follow' | 'references' }>;

/**
 * Why a document cannot be rendered, or `undefined` when it can.
 * Shared by the provider and the open command so both refuse for the same reason.
 */
function detailsIdentity(nodeId: string, details: DefinitionDetails): string {
	const definition = details.definition;
	return JSON.stringify([
		nodeId,
		definition === undefined
			? null
			: [
					definition.kind,
					definition.type,
					definition.range ?? null,
					definition.defaultValue ?? null,
					definition.multiplicity ?? null,
					definition.destination ?? null,
					definition.literals ?? null,
					definition.description ?? null,
					definition.file,
					definition.fileName
				],
		details.definitionCount ?? null
	]);
}

export function gateReason(text: string, filePath: string): string | undefined {
	const name = path.basename(filePath);
	if (!isArxmlPath(filePath)) {
		return `"${name}" is not an .arxml file, so the ECUC Values editor cannot show it.`;
	}
	if (!isEcucValues(text, filePath)) {
		return `"${name}" contains no ECUC values, so the ECUC Values editor cannot show it.`;
	}
	return undefined;
}

function editorSettings(): { sort: SortMode; sortExcept: readonly string[] } {
	const config = vscode.workspace.getConfiguration('arxmlScope.ecuc.editor');
	const sort = config.get<SortMode>('sort', 'all');
	return {
		sort: sort === 'declaration' ? 'declaration' : 'all',
		sortExcept: config.get<string[]>('sortExcept', [...SORT_EXCEPTIONS]),
	};
}

/** The curated `editor.*` values the Monaco surface inherits. */
function monacoSettings(): MonacoSettings {
	const config = vscode.workspace.getConfiguration('editor');
	return {
		fontFamily: config.get<string>('fontFamily'),
		fontSize: config.get<number>('fontSize'),
		lineHeight: config.get<number>('lineHeight'),
		fontWeight: config.get<string>('fontWeight'),
		wordWrap: config.get<'on' | 'off' | 'wordWrapColumn' | 'bounded'>('wordWrap', 'off'),
		wordWrapColumn: config.get<number>('wordWrapColumn'),
		minimap: config.get<boolean>('minimap.enabled', true),
		stickyScroll: config.get<boolean>('stickyScroll.enabled', true),
		indentationGuides: config.get<boolean>('guides.indentation', true),
		bracketPairGuides: config.get<boolean | 'active'>('guides.bracketPairs', false),
		cursorStyle: config.get<MonacoSettings['cursorStyle']>('cursorStyle'),
		cursorBlinking: config.get<MonacoSettings['cursorBlinking']>('cursorBlinking', 'blink'),
		smoothScrolling: config.get<boolean>('smoothScrolling', true),
		renderWhitespace: config.get<MonacoSettings['renderWhitespace']>('renderWhitespace', 'selection'),
	};
}


export class EcucCustomEditorProvider implements vscode.CustomEditorProvider<EcucDocument> {
	private readonly changeEmitter = new vscode.EventEmitter<
		vscode.CustomDocumentEditEvent<EcucDocument>
	>();
	/** VS Code's dirty/close prompts listen here; the page keeps its own draft history. */
	readonly onDidChangeCustomDocument = this.changeEmitter.event;
	/** Open panels by document, so `selectNode` can reach a panel that already exists. */
	private readonly panels = new Map<string, vscode.WebviewPanel>();
	/** The live session for each panel, for save/revert hooks that only get the document. */
	private readonly sessions = new Map<string, EditorSession>();
	/** Coalesces file-watcher events while one external check is still reading disk. */
	private readonly externalChecks = new Map<string, Promise<void>>();
	/** Selections requested before their panel existed, consumed by `resolveCustomEditor`. */
	private readonly pending = new Map<string, string>();
	/**
	 * The node each open panel is currently focused on. The re-scan payload carries it,
	 * so a change to the document cannot silently move the selection back to whatever
	 * node the editor happened to be opened at.
	 */
	private readonly selections = new Map<string, string>();
	/**
	 * The normalized condition entries. Without a store (unit tests) they live
	 * for the provider's lifetime only; a real workspace passes a
	 * `ConditionValueStore` over `context.workspaceState`.
	 */
	private conditionEntries: ConditionEntry[];
	/** Persists the normalized condition entries; absent in unit tests. */
	private readonly conditionStore?: ConditionValueStore;
	/** The extension root, for `asWebviewUri` on the bundled page assets. */
	private readonly extensionUri: vscode.Uri;
	/** Definition lookup and change notifications; absent in unit tests. */
	private readonly definitionSource?: DefinitionSource;
	/** The Rust engine process; absent in unit tests, which drive the TypeScript path. */
	private readonly engine?: CoreEngine;
	/** Told when a save cannot alter the index projection; absent in unit tests. */
	private readonly noteStableSave?: (uri: vscode.Uri) => void;
	/** Optional boot timing log; absent in unit tests. */
	private readonly log: (line: string) => void;

	constructor(
		conditionStore?: ConditionValueStore,
		extensionUri?: vscode.Uri,
		definitionSource?: DefinitionSource,
		engine?: CoreEngine,
		noteStableSave?: (uri: vscode.Uri) => void,
		log?: (line: string) => void
	) {
		this.conditionStore = conditionStore;
		this.conditionEntries = storedConditionEntries(conditionStore);
		this.extensionUri = resolvedExtensionUri(extensionUri);
		this.definitionSource = definitionSource;
		this.engine = engine;
		this.noteStableSave = noteStableSave;
		this.log = log ?? (() => undefined);
	}

	/** A bundled page asset URI, with a plain fallback for unit-test stubs. */
	private asset(webview: vscode.Webview, name: string): string {
		return typeof webview.asWebviewUri === 'function'
			? webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'dist', name)).toString()
			: `https://webview.test/${name}`;
	}

	/** The editor page's static shell plus its bundled script/style URIs. */
	private html(webview: vscode.Webview): string {
		const cspSource = webview.cspSource || 'https://webview.test';
		return editorShell({
			cspSource,
			scriptUri: this.asset(webview, 'editorViewer.js'),
			styleUri: this.asset(webview, 'editorViewer.css'),
			workerUri: this.asset(webview, 'monaco.worker.js'),
			nonce: randomBytes(16).toString('base64'),
		});
	}

	/** The evaluation map, rebuilt from the same normalization `load` applies. */
	private conditionValues(): Map<string, ConditionValue> {
		return parseConditionEntries(this.conditionEntries).values;
	}

	/** The row-build options for one panel: settings and conditions. */
	private rowOptions(_key: string): RowBuildOptions {
		return { ...editorSettings(), conditions: this.conditionValues() };
	}

	/** Engine-built rows, annotated from its own workspace instead of a host lookup. */
	private async engineRows(
		session: EditorSession,
		onChunk?: (chunk: EngineRowChunk) => void
	): Promise<ReturnType<typeof buildRows>['rows']> {
		const engine = this.engine;
		if (engine === undefined || session.engineDocId === undefined) {
			throw new Error('no engine document');
		}
		const settings = editorSettings();
		return engine.documentRows(
			session.engineDocId,
			{
				sort: settings.sort,
				sortExcept: settings.sortExcept,
				conditions: Object.fromEntries(this.conditionValues())
			},
			onChunk
		);
	}

	/**
	 * Posts the row store in bounded batches, yielding to the event loop between
	 * posts so the extension host stays responsive. A batch sequence is dropped
	 * as soon as the document moves to another revision.
	 */
	private async postRowBatches(
		panel: vscode.WebviewPanel,
		document: EcucDocument,
		revision: number,
		rows: ReturnType<typeof buildRows>['rows']
	): Promise<void> {
		const started = Date.now();
		const last = Math.max(0, Math.ceil(rows.length / ROW_BATCH) - 1);
		for (let seq = 0; seq <= last; seq++) {
			if (document.version !== revision) {
				return;
			}
			const batch = rows.slice(seq * ROW_BATCH, (seq + 1) * ROW_BATCH);
			const final = seq === last;
			await panel.webview.postMessage({
				type: 'documentRows',
				revision,
				seq,
				last: final,
				rows: batch
			});
			await panel.webview.postMessage({
				type: 'parseProgress',
				revision,
				phase: final ? 'ready' : 'rows',
				rowsDone: Math.min(rows.length, (seq + 1) * ROW_BATCH),
				rowsTotal: rows.length
			});
			if (!final) {
				await new Promise<void>((resolve) => setImmediate(resolve));
			}
		}
		this.log(
			`[boot] ${path.basename(document.uri.fsPath)} rows ${Date.now() - started}ms batches ${last + 1}`
		);
	}

	public async openCustomDocument(
		uri: vscode.Uri,
		context: vscode.CustomDocumentOpenContext,
		token: vscode.CancellationToken
	): Promise<EcucDocument> {
		return EcucDocument.open(uri, context.backupId, token);
	}

	public async saveCustomDocument(document: EcucDocument, token: vscode.CancellationToken): Promise<void> {
		await this.saveCustomDocumentAs(document, document.uri, token);
	}

	public async saveCustomDocumentAs(
		document: EcucDocument,
		destination: vscode.Uri,
		token: vscode.CancellationToken
	): Promise<void> {
		if (token.isCancellationRequested) {
			return;
		}
		const session = this.sessions.get(document.uri.toString());
		await this.flushSession(session);
		if (!(await writeDocumentBytes(document, destination))) {
			return;
		}
		if (session === undefined) {
			document.moveTo(destination);
			return;
		}
		await this.moveDocumentIdentity(document, session, destination);
		this.postDirty(session);
	}

	/** Moves the tab, watcher, index registration and subsequent saves to `destination`. */
	private async moveDocumentIdentity(
		document: EcucDocument,
		session: EditorSession,
		destination: vscode.Uri
	): Promise<void> {
		document.moveTo(destination);
		const oldKey = session.key;
		const newKey = destination.toString();
		if (oldKey === newKey) {
			return;
		}
		const selection = this.selections.get(oldKey);
		const pending = this.pending.get(oldKey);
		const external = this.externalChecks.get(oldKey);
		this.sessions.delete(oldKey);
		this.panels.delete(oldKey);
		this.selections.delete(oldKey);
		this.pending.delete(oldKey);
		this.externalChecks.delete(oldKey);
		session.key = newKey;
		this.sessions.set(newKey, session);
		this.panels.set(newKey, session.panel);
		moveEntry(this.selections, oldKey, newKey, selection);
		moveEntry(this.pending, oldKey, newKey, pending);
		moveEntry(this.externalChecks, oldKey, newKey, external);
		session.rebind();
		await this.reloadEngineDocument(session);
		this.updateTitle(session);
	}

	public async revertCustomDocument(document: EcucDocument, token: vscode.CancellationToken): Promise<void> {
		if (token.isCancellationRequested) {
			return;
		}
		const disk = await readDiskDocument(document.uri);
		if (disk === undefined) {
			return;
		}
		document.restore(disk.text, disk.encoding, disk.sizeBytes);
		const session = this.sessions.get(document.uri.toString());
		if (session !== undefined) {
			await this.finishRevert(session);
		}
	}

	private async flushSession(session: EditorSession | undefined): Promise<void> {
		if (session !== undefined) {
			await this.flushBeforeSave(session);
		}
	}

	private async finishRevert(session: EditorSession): Promise<void> {
		await this.reloadEngineDocument(session);
		if (session.engineDocId === undefined) {
			session.rescan();
		}
		this.postDirty(session);
	}

	public async backupCustomDocument(
		document: EcucDocument,
		context: vscode.CustomDocumentBackupContext,
		token: vscode.CancellationToken
	): Promise<vscode.CustomDocumentBackup> {
		await writeEcucBackup(document, context.destination, token);
		return {
			id: context.destination.toString(),
			delete: () => {
				void vscode.workspace.fs.delete(context.destination).then(undefined, () => undefined);
			},
		};
	}

	public resolveCustomEditor(
		document: EcucDocument,
		panel: vscode.WebviewPanel,
		_token: vscode.CancellationToken
	): void {
		const key = document.uri.toString();
		this.panels.set(key, panel);

		const text = document.text;
		const reason = gateReason(text, document.uri.fsPath);
		if (reason) {
			// Explain, then hand the file back to the text editor. Nothing is rendered:
			// `webview.html` is never set, so there is no empty shell to flash.
			void vscode.window.showWarningMessage(reason);
			void vscode.commands.executeCommand('vscode.openWith', document.uri, 'default');
			panel.onDidDispose(() => this.forget(key));
			return;
		}

		this.startEditor(document, panel);
	}

	/** Start the normal editor path for an accepted document. */
	private startEditor(document: EcucDocument, panel: vscode.WebviewPanel): void {
		const key = document.uri.toString();
		const disposables: vscode.Disposable[] = [];
		this.resumeSelection(key);
		const bootStart = Date.now();
		const bootName = path.basename(document.uri.fsPath);
		// Markup first: the shell paints immediately, then the first push scans
		// after the page says it is ready. A large scan never blocks the panel.
		panel.webview.options = {
			enableScripts: true,
			localResourceRoots: [this.extensionUri],
		};
		panel.webview.html = this.html(panel.webview);
		this.log(`[boot] ${bootName} html ${Date.now() - bootStart}ms`);

		let model: EcucDocumentModel | undefined;
		const scanModel = (): EcucDocumentModel => {
			if (model === undefined) {
				const started = Date.now();
				model = scanEcucValues(document.text);
				this.log(
					`[boot] ${bootName} scan ${Date.now() - started}ms index ${model.pathIndex.size}`
				);
			}
			return model;
		};

		// Distinguish a script that never ran from an editor that is still mounting.
		let bootSession: EditorSession | undefined;
		const boot = this.createBoot(document, panel, () => bootSession);

		// The single refresh path: an accepted buffer change â€” an edit, undo/redo, a
		// structural action or a replace â€” re-scans and pushes row data, so no range on
		// screen can outlive the text it points at. The same push serves a settings
		// change, which re-renders the model that is already scanned.
		// The engine answers edits without touching the TypeScript model, so the model
		// goes stale until something needs it. `push` and `model()` re-scan first.
		const state = { stale: false };
		const rescanModel = (): void => {
			model = scanEcucValues(document.text);
			state.stale = false;
		};
		const push = (): void => {
			if (state.stale) {
				rescanModel();
			}
			const revision = document.version;
			const scanned = scanModel();
			const current = this.selections.get(key);
			const header = documentHeader(scanned);
			const postDocument = (): void => {
				session.detailsRequest++;
				session.lastDetailsKey = undefined;
				void panel.webview.postMessage({
					type: 'document',
					document: {
						selectedId: current,
						header,
						settings: monacoSettings(),
						revision,
						dirty: document.dirty
					},
				});
			};
			const post = (rows: ReturnType<typeof buildRows>['rows']): void => {
				// Header first, then bounded row batches. The page owns the row
				// store; a re-scan replaces it without markup.
				session.rowsInFlight++;
				postDocument();
				const selectedRow = current === undefined ? undefined : rows.find((row) => row.id === current);
				session.lastDetailsKey =
					selectedRow === undefined || current === undefined
						? undefined
						: detailsIdentity(current, {
								definition: selectedRow.definition,
								definitionCount: selectedRow.definitionCount
							});
				boot.progress();
				void this.postRowBatches(panel, document, revision, rows).finally(() => {
					session.rowsInFlight = Math.max(0, session.rowsInFlight - 1);
				});
			};
			const active = bootSession;
			const engineSession = this.activeEngineSession(active);
			if (engineSession !== undefined) {
				// The engine is the single row producer. The TypeScript build is
				// only the fallback when the engine cannot answer.
				session.rowsInFlight++;
				postDocument();
				const started = Date.now();
				let seq = 0;
				let rowsDone = 0;
				let rowsTotal: number | undefined;
				let firstChunkAt: number | undefined;
				let lastChunkAt: number | undefined;
				const onChunk = (chunk: EngineRowChunk): void => {
					if (document.version !== revision) {
						return;
					}
					const now = Date.now();
					if (firstChunkAt === undefined) {
						firstChunkAt = now;
						boot.progress();
					}
					lastChunkAt = now;
					rowsDone += chunk.rows.length;
					if (chunk.total !== undefined) {
						rowsTotal = chunk.total;
					}
					const selectedRow = current === undefined ? undefined : chunk.rows.find((row) => row.id === current);
					if (selectedRow !== undefined && current !== undefined) {
						session.lastDetailsKey = detailsIdentity(current, {
							definition: selectedRow.definition,
							definitionCount: selectedRow.definitionCount
						});
					}
					const batchSeq = seq++;
					void panel.webview.postMessage({
						type: 'documentRows',
						revision,
						seq: batchSeq,
						last: chunk.last,
						rows: chunk.rows
					});
					void panel.webview.postMessage({
						type: 'parseProgress',
						revision,
						phase: chunk.last ? 'ready' : 'rows',
						rowsDone,
						...(rowsTotal === undefined ? {} : { rowsTotal })
					});
				};
				void this.engineRows(engineSession, onChunk)
					.then(() => {
						if (document.version !== revision) {
							return;
						}
						const end = Date.now();
						this.log(
							`[boot] ${path.basename(document.uri.fsPath)} rows ${end - started}ms batches ${seq} first-chunk ${
								firstChunkAt === undefined ? 'n/a' : firstChunkAt - started
							}ms last-chunk ${lastChunkAt === undefined ? 'n/a' : lastChunkAt - started}ms`
						);
					})
					.catch((error) => {
						this.log(
							`[engine] rows failed: ${error instanceof Error ? error.message : String(error)}; using TypeScript rows`
						);
						if (document.version === revision) {
							post(buildRows(scanned, this.rowOptions(key)).rows);
						}
					})
					.finally(() => {
						session.rowsInFlight = Math.max(0, session.rowsInFlight - 1);
					});
			} else {
				this.log(`[boot] ${path.basename(document.uri.fsPath)} engine unavailable; using TypeScript rows`);
				post(buildRows(scanned, this.rowOptions(key)).rows);
			}
			this.updateTitle(session);
		};

		// The engine keeps the text and the rows, so an accepted edit is answered with a
		// one-row patch. Without a handle (unit tests, engine still opening, a structural
		// change) the full TypeScript re-scan remains the single fallback.
		const session: EditorSession = {
			document,
			panel,
			key,
			boot,
			bootStart,
			state,
			indexStable: false,
			reparseLogged: false,
			quarantined: false,
			released: false,
			ready: false,
			rowsInFlight: 0,
			findCache: { revision: document.version, entries: new Map() },
			editChain: Promise.resolve(),
			flushes: new Map(),
			flushSequence: 0,
			detailsRequest: 0,
			model: () => {
				if (state.stale) {
					rescanModel();
				}
				return scanModel();
			},
			push,
			rescan: () => {
				rescanModel();
				push();
			},
			rebind: () => undefined
		};

		bootSession = session;
		this.sessions.set(key, session);
		this.log(`[document] ${document.contentId}`);
		const bindings: vscode.Disposable[] = [];
		const bind = (): void => {
			for (const disposable of bindings.splice(0)) {
				disposable.dispose();
			}
			bindings.push(
				document.onDidDispose(() => {
					void this.release(session);
					this.forget(session.key);
				})
			);
			const trackedIndex = this.definitionSource?.registerOpenDocument?.(document.uri, () => document.text);
			if (trackedIndex !== undefined) {
				bindings.push(trackedIndex);
			}
			bindings.push(this.watchDocument(document, session));
		};
		bind();
		session.rebind = bind;
		disposables.push(new vscode.Disposable(() => bindings.splice(0).forEach((disposable) => disposable.dispose())));
		this.updateTitle(session);

		disposables.push(
			vscode.window.onDidChangeActiveColorTheme(() => {
				void panel.webview.postMessage({ type: 'theme' });
			})
		);

		// `arxmlScope.ecuc.editor.sort` / `sortExcept` are read at every render, but
		// nothing re-renders an open panel on its own, so without this the setting would
		// only take effect after the document next changed or the editor was reopened.
		disposables.push(
			vscode.workspace.onDidChangeConfiguration((event) => {
				if (event.affectsConfiguration('arxmlScope.ecuc.editor')) {
					push();
				}
				if (event.affectsConfiguration('editor')) {
					void panel.webview.postMessage({ type: 'settings', settings: monacoSettings() });
				}
			})
		);

		// A definition file saved elsewhere changes only the current node's details;
		// refresh that projection instead of repainting the document and every row.
		if (this.definitionSource !== undefined) {
			disposables.push(this.definitionSource.subscribe(() => void this.refreshDetails(session)));
		}

		session.engineOpening = this.openEngineDocument(session).finally(() => {
			session.engineOpening = undefined;
		});

		disposables.push(
			copyDirty.onDidChange((changed) => {
				if (changed === key) {
					this.postCopyDirty(session);
				}
			})
		);

		disposables.push(
			panel.webview.onDidReceiveMessage((raw: unknown) => this.handlePanelMessage(raw, session))
		);

		panel.onDidDispose(() => {
			boot.dispose();
			for (const disposable of disposables) {
				disposable.dispose();
			}
			void this.release(session);
			this.forget(key);
		});
	}

	/**
	 * Drops one session's borrowed engine document. Both the panel and the document
	 * dispose paths call it, so it is idempotent. An in-flight open is awaited so the
	 * id it produces is closed instead of leaked.
	 */
	private async release(session: EditorSession): Promise<void> {
		if (session.released) {
			return;
		}
		session.released = true;
		session.findCache.entries.clear();
		try {
			await session.engineOpening;
		} catch {
			// The open already reported its own failure.
		}
		const docId = session.engineDocId;
		if (docId === undefined) {
			return;
		}
		session.engineDocId = undefined;
		try {
			await this.engine?.closeDocument(docId);
		} catch {
			// A dead engine already dropped the document.
		}
	}

	/** Releases everything this provider keeps for a document. */
	private forget(key: string): void {
		this.panels.delete(key);
		this.sessions.delete(key);
		this.selections.delete(key);
		this.pending.delete(key);
	}

	/** Keep the webview tab title on the file name; the native dirty dot owns unsaved state. */
	private updateTitle(session: EditorSession): void {
		const title = path.basename(session.document.uri.fsPath);
		if (session.panel.title !== title) {
			session.panel.title = title;
		}
	}

	/** Push the revision and dirty flag after a host-side change or save. */
	private postDirty(session: EditorSession): void {
		this.updateTitle(session);
		void session.panel.webview.postMessage({
			type: 'dirty',
			dirty: session.document.dirty,
			revision: session.document.version
		});
	}

	/** Push the rows a merge copy wrote and the user has not saved yet. */
	private postCopyDirty(session: EditorSession): void {
		void session.panel.webview.postMessage({
			type: 'copyDirty',
			rows: copyDirty.keys(session.document.uri)
		});
	}

	/** Ask the page for its final pending values, then let the queued writes finish. */
	private async flushBeforeSave(session: EditorSession): Promise<void> {
		if (!session.ready) {
			await session.editChain;
			return;
		}
		const requestId = (session.flushSequence += 1);
		let timer: ReturnType<typeof setTimeout> | undefined;
		const answer = new Promise<void>((resolve) => {
			const finish = (): void => {
				if (timer !== undefined) {
					clearTimeout(timer);
					timer = undefined;
				}
				resolve();
			};
			session.flushes.set(requestId, finish);
			timer = setTimeout(() => {
				if (session.flushes.delete(requestId)) {
					finish();
				}
			}, FLUSH_TIMEOUT_MS);
		});
		await session.panel.webview.postMessage({ type: 'flushEdits', requestId });
		// Never let a silent page hold the save past the timeout: the document is
		// saved as it stands, exactly as it would be without the handshake.
		await answer;
		await session.editChain;
	}

	private resolveFlush(session: EditorSession, requestId: number): void {
		const resolve = session.flushes.get(requestId);
		if (resolve !== undefined) {
			session.flushes.delete(requestId);
			resolve();
		}
	}

	/** Saves the buffer after the page's accepted edits have drained. */
	private async saveDocument(session: EditorSession): Promise<void> {
		await this.saveCustomDocument(session.document, new vscode.CancellationTokenSource().token);
	}

	/** Watches the backing file while the panel is open. */
	private watchDocument(document: EcucDocument, session: EditorSession): vscode.Disposable {
		const check = (): void => {
			void this.handleExternalChange(document, session);
		};
		if (document.uri.scheme !== 'file') {
			return new vscode.Disposable(() => undefined);
		}
		if (vscode.workspace.getWorkspaceFolder(document.uri) !== undefined) {
			const watcher = vscode.workspace.createFileSystemWatcher(
				new vscode.RelativePattern(
					vscode.Uri.file(path.dirname(document.uri.fsPath)),
					path.basename(document.uri.fsPath)
				)
			);
			return vscode.Disposable.from(watcher, watcher.onDidChange(check), watcher.onDidCreate(check));
		}
		// A file opened outside every workspace folder is not covered by VS Code's
		// workspace watcher; poll it with Node instead.
		const listener = (current: fs.Stats, previous: fs.Stats): void => {
			if (current.mtimeMs !== previous.mtimeMs || current.size !== previous.size) {
				check();
			}
		};
		fs.watchFile(document.uri.fsPath, { interval: 500 }, listener);
		return new vscode.Disposable(() => fs.unwatchFile(document.uri.fsPath, listener));
	}

	/**
	 * A write from outside the editor. A clean buffer adopts the new bytes; a dirty one
	 * asks before discarding the local draft. Our own save can trigger the watcher too,
	 * so equal text is ignored.
	 */
	private async handleExternalChange(document: EcucDocument, session: EditorSession): Promise<void> {
		const key = document.uri.toString();
		const previous = this.externalChecks.get(key) ?? Promise.resolve();
		// Every watcher event gets its own check, in order, so a second write while a
		// prompt is open is not dropped and the latest disk state wins.
		const next = previous
			.catch(() => undefined)
			.then(() => this.checkExternalChange(document, session))
			.catch(() => undefined);
		this.externalChecks.set(key, next);
		try {
			await next;
		} finally {
			if (this.externalChecks.get(key) === next) {
				this.externalChecks.delete(key);
			}
		}
	}

	private async checkExternalChange(document: EcucDocument, session: EditorSession): Promise<void> {
		const disk = await readDiskDocument(document.uri);
		if (disk === undefined || disk.text === document.text) {
			return;
		}
		if (!document.dirty) {
			await this.adoptExternalText(document, session, disk);
			return;
		}
		await this.resolveExternalConflict(document, session);
	}

	private async adoptExternalText(
		document: EcucDocument,
		session: EditorSession,
		disk: { text: string; encoding: DetectedEncoding; sizeBytes: number }
	): Promise<void> {
		document.restore(disk.text, disk.encoding, disk.sizeBytes);
		await this.reloadEngineDocument(session);
		if (session.engineDocId === undefined) {
			session.rescan();
		}
		this.postDirty(session);
	}

	private async resolveExternalConflict(document: EcucDocument, session: EditorSession): Promise<void> {
		const name = path.basename(document.uri.fsPath);
		const choice = await vscode.window.showWarningMessage(
			`"${name}" changed on disk. Reloading discards your unsaved changes.`,
			{ modal: true },
			'Reload from Disk',
			'Keep My Changes'
		);
		if (choice !== 'Reload from Disk') {
			return;
		}
		// VS Code owns the dirty flag and the undo stack, so ask it to revert the editor
		// rather than silently replacing the buffer underneath it.
		const version = document.version;
		session.panel.reveal(session.panel.viewColumn);
		await vscode.commands.executeCommand('workbench.action.files.revert');
		if (document.version === version) {
			await this.revertCustomDocument(document, new vscode.CancellationTokenSource().token);
		}
	}

	/** Consumes a pending selection for a panel that just opened, or restores the last one. */
	private resumeSelection(key: string): void {
		const selectedId = this.pending.get(key) ?? this.selections.get(key);
		this.pending.delete(key);
		if (selectedId !== undefined) {
			this.selections.set(key, selectedId);
		}
	}

	/** One page message: protocol guard, session messages, then node-id messages. */
	private handlePanelMessage(raw: unknown, session: EditorSession): void {
		if (!editorMessageType(raw)) {
			return;
		}
		const message = raw as EditorWebviewToProvider;
		if (this.handleSessionMessage(message, session)) {
			return;
		}
		this.handleNodeMessage(message, session);
	}

	/** Handles the messages that carry no node id; true when one matched. */
	private handleSessionMessage(message: EditorWebviewToProvider, session: EditorSession): boolean {
		if (this.handleSessionCommand(message, session)) {
			return true;
		}
		return this.handleFindReplaceMessage(message, session);
	}

	private handleSessionCommand(message: EditorWebviewToProvider, session: EditorSession): boolean {
		if (this.handleBootMessage(message, session)) {
			return true;
		}
		if (message.type === 'conditions') {
			this.handleConditions(message, session);
			return true;
		}
		return this.handleSessionAction(message, session);
	}

	private handleBootMessage(message: EditorWebviewToProvider, session: EditorSession): boolean {
		if (message.type === 'bootStarted') {
			session.boot.scriptStarted();
			this.log(`[boot] ${path.basename(session.document.uri.fsPath)} script ${Date.now() - session.bootStart}ms`);
			return true;
		}
		if (message.type === 'ready') {
			this.handleReady(session);
			return true;
		}
		return false;
	}

	private handleSessionAction(message: EditorWebviewToProvider, session: EditorSession): boolean {
		if (isHistoryCommand(message.type)) {
			// Undo/redo must not overtake a write-through edit that is still draining.
			session.editChain = session.editChain
				.then(async () => {
					await vscode.commands.executeCommand(message.type);
				})
				.catch(() => undefined);
			return true;
		}
		if (message.type === 'reload') {
			session.rescan();
			return true;
		}
		if (message.type === 'flushed') {
			this.handleFlushed(message, session);
			return true;
		}
		return this.handleSaveMessage(message, session);
	}

	private handleFlushed(
		message: Extract<EditorWebviewToProvider, { type: 'flushed' }>,
		session: EditorSession
	): void {
		if (typeof message.requestId === 'number') {
			this.resolveFlush(session, message.requestId);
		}
	}

	private handleSaveMessage(message: EditorWebviewToProvider, session: EditorSession): boolean {
		if (message.type !== 'save') {
			return false;
		}
		void this.saveDocument(session);
		return true;
	}

	private handleFindReplaceMessage(message: EditorWebviewToProvider, session: EditorSession): boolean {
		if (message.type === 'find') {
			void this.handleFind(message, session);
			return true;
		}
		if (message.type === 'replace') {
			session.editChain = session.editChain
				.then(() => this.handleReplace(message, session))
				.catch(() => undefined);
			return true;
		}
		return false;
	}

	private engineForFind(session: EditorSession): { engine: CoreEngine; docId: number } | undefined {
		const engine = this.engine;
		const docId = session.engineDocId;
		if (engine?.searchDocument === undefined || docId === undefined) {
			return undefined;
		}
		return { engine, docId };
	}

	private engineForReplace(session: EditorSession): { engine: CoreEngine; docId: number } | undefined {
		const engine = this.engine;
		const docId = session.engineDocId;
		if (engine?.replaceDocument === undefined || docId === undefined) {
			return undefined;
		}
		return { engine, docId };
	}

	private async handleFind(
		message: Extract<EditorWebviewToProvider, { type: 'find' }>,
		session: EditorSession
	): Promise<void> {
		const requestId = message.requestId;
		try {
			await session.engineOpening;
			const target = this.engineForFind(session);
			if (target === undefined) {
				await this.postFindError(session, requestId, 'Search is unavailable because the engine document is not open');
				return;
			}
			const revision = session.document.version;
			const cache = session.findCache;
			if (cache.revision !== revision) {
				cache.entries.clear();
				cache.revision = revision;
			}
			const cacheKey = findCacheKey(message.query, message.options);
			const cached = cache.entries.get(cacheKey);
			if (cached !== undefined) {
				await session.panel.webview.postMessage({ type: 'findResult', requestId, result: cached });
				return;
			}
			const result = await target.engine.searchDocument!(target.docId, message.query, message.options);
			const partial = session.rowsInFlight > 0;
			const answer: FindResult = {
				...result,
				revision,
				...(partial ? { partial: true } : {})
			};
			if (!partial && session.document.version === revision) {
				cache.entries.set(cacheKey, answer);
				while (cache.entries.size > FIND_CACHE_LIMIT) {
					const oldest = cache.entries.keys().next().value;
					if (oldest === undefined) {
						break;
					}
					cache.entries.delete(oldest);
				}
			}
			await session.panel.webview.postMessage({ type: 'findResult', requestId, result: answer });
		} catch (error) {
			this.noteEngineQuarantine(session);
			await this.postFindError(session, requestId, describeError(error));
		}
	}

	private async postFindError(session: EditorSession, requestId: number, reason: string): Promise<void> {
		try {
			await session.panel.webview.postMessage({
				type: 'findResult',
				requestId,
				result: { matches: [], total: 0, limited: false },
				error: reason
			});
		} catch {
			// A disposed panel has nothing left to answer.
		}
	}

	private async handleReplace(
		message: Extract<EditorWebviewToProvider, { type: 'replace' }>,
		session: EditorSession
	): Promise<void> {
		await session.engineOpening;
		const target = this.engineForReplace(session);
		if (target === undefined) {
			await this.postReplaceError(
				session,
				message.requestId,
				'Replace is unavailable because the engine document is not open'
			);
			return;
		}
		try {
			await this.performReplace(target.engine, message, session, target.docId);
		} catch (error) {
			this.noteEngineQuarantine(session);
			await this.postReplaceError(session, message.requestId, describeError(error));
		}
	}

	private async performReplace(
		engine: CoreEngine,
		message: Extract<EditorWebviewToProvider, { type: 'replace' }>,
		session: EditorSession,
		docId: number
	): Promise<void> {
		const { type: _type, requestId, ...request } = message;
		const result = await engine.replaceDocument!(docId, request);
		if (result.ok && result.plans.length > 0) {
			const applied = await this.applyReplacePlans(session, result);
			if (!applied.ok) {
				result.ok = false;
				result.reason = applied.reason;
			}
		}
		await session.panel.webview.postMessage({ type: 'replaceResult', requestId, result });
	}

	private async postReplaceError(session: EditorSession, requestId: number, reason: string): Promise<void> {
		await session.panel.webview.postMessage({
			type: 'replaceResult',
			requestId,
			result: {
				ok: false,
				plans: [],
				reason,
				replacedFields: 0,
				replacedOccurrences: 0,
				stopped: false
			}
		});
	}

	/** Applies every plan to the buffer as one change; ranges are UTF-16 offsets. */
	private async applyReplacePlans(
		session: EditorSession,
		result: ReplaceResult
	): Promise<{ ok: true } | { ok: false; reason: string }> {
		const edits = result.plans.map((plan) => ({
			start: plan.record.range.start,
			end: plan.record.range.end,
			text: plan.record.newText
		}));
		try {
			await this.applyBufferEdits(session, edits);
		} catch {
			return { ok: false, reason: 'the replace spans moved before they could be applied' };
		}
		return { ok: true };
	}

	private createBoot(
		document: EcucDocument,
		panel: vscode.WebviewPanel,
		session: () => EditorSession | undefined
	): BootPhases {
		return watchBootPhases(
			{
				script: () => this.warnBoot(document, panel, 'script', session),
				ready: () => this.warnBoot(document, panel, 'ready', session)
			},
			BOOT_TIMEOUT_MS,
			READY_TIMEOUT_MS
		);
	}

	private warnBoot(
		document: EcucDocument,
		panel: vscode.WebviewPanel,
		phase: 'script' | 'ready',
		getSession: () => EditorSession | undefined
	): void {
		const name = path.basename(document.uri.fsPath);
		const elapsed = bootElapsed(getSession());
		const message = bootMessage(name, phase, elapsed);
		this.log(`[boot] ${name} ${phase} timeout${elapsed}`);
		void vscode.window.showWarningMessage(message, ...bootActions(phase)).then((choice) => {
			this.handleBootChoice(choice, document, panel, getSession);
		});
	}

	private handleBootChoice(
		choice: string | undefined,
		document: EcucDocument,
		panel: vscode.WebviewPanel,
		getSession: () => EditorSession | undefined
	): void {
		if (choice === 'Reload Editor') {
			this.reloadBoot(document, panel, getSession);
		} else if (choice === 'Open Developer Tools') {
			void vscode.commands.executeCommand('workbench.action.webview.openDeveloperTools').then(undefined, () => undefined);
		}
	}

	private reloadBoot(
		document: EcucDocument,
		panel: vscode.WebviewPanel,
		getSession: () => EditorSession | undefined
	): void {
		const session = getSession();
		session?.boot.dispose();
		panel.webview.html = this.html(panel.webview);
		if (session !== undefined) {
			session.boot = this.createBoot(document, panel, getSession);
		}
		this.log(`[boot] ${path.basename(document.uri.fsPath)} reload requested`);
	}

	private handleReady(session: EditorSession): void {
		session.ready = true;
		session.boot.ready();
		this.log(`[boot] ${path.basename(session.document.uri.fsPath)} ready ${Date.now() - session.bootStart}ms`);
		// The page can be reloaded without reopening the panel; re-post the
		// host's current entries and the row document so a reload cannot show
		// stale values or an empty tree.
		void session.panel.webview.postMessage({ type: 'conditions', entries: this.conditionEntries });
		this.postLargeFileNotice(session);
		session.push();
		this.postCopyDirty(session);
	}

	/**
	 * Above `largeFileMB` the editor still opens; the page is told that rows
	 * arrive in batches so an empty-looking tree is understood as progress.
	 * The editor deliberately has no size gate.
	 */
	private postLargeFileNotice(session: EditorSession): void {
		const limitMb = vscode.workspace
			.getConfiguration('arxmlScope.ecuc.editor')
			.get<number>('largeFileMB', 50);
		const bytes = Buffer.byteLength(session.document.text, 'utf8');
		if (bytes < limitMb * 1048576) {
			return;
		}
		const sizeMb = (bytes / 1048576).toFixed(1);
		void session.panel.webview.postMessage({
			type: 'notice',
			message: `${sizeMb} MB document: rows are built in batches, so the editor stays responsive while they arrive.`,
			kind: 'info'
		});
	}

	private handleConditions(
		message: Extract<EditorWebviewToProvider, { type: 'conditions' }>,
		session: EditorSession
	): void {
		// A non-array payload is ignored rather than treated as "clear all membership".
		if (!Array.isArray(message.entries)) {
			return;
		}
		const parsed = parseConditionEntries(message.entries);
		this.conditionEntries = parsed.entries;
		void this.conditionStore?.save(parsed.entries);
		if (parsed.invalid.length > 0) {
			void session.panel.webview.postMessage({
				type: 'notice',
				message: invalidConditionsText(parsed.invalid),
				kind: 'warn',
				scope: 'conditions',
			});
		}
		session.push();
	}

	/** Dispatches one node-id message: navigation first, then edits and structure. */
	private handleNodeMessage(message: EditorWebviewToProvider, session: EditorSession): void {
		const nodeId = messageNodeId(message);
		if (nodeId === undefined) {
			return;
		}
		if (isNavigationMessage(message)) {
			void this.handleNavigation(message, nodeId, session);
			return;
		}
		if (message.type === 'edit') {
			this.handleEditMessage(message, nodeId, session);
			return;
		}
		this.handleStructureMessage(message, nodeId, session);
	}

	private async handleNavigation(
		message: NavigationMessage,
		nodeId: string,
		session: EditorSession
	): Promise<void> {
		const model = session.model();
		if (message.type === 'reveal') {
			await this.revealEntry(model, nodeId, session);
			return;
		}
		if (message.type === 'follow') {
			await this.followEntry(model, nodeId, session);
			return;
		}
		// A stale id keeps the old no-path notice instead of silently doing nothing.
		await this.findReferences(session.document, this.nodeEntry(model, nodeId), session.panel);
	}

	private async revealEntry(
		model: ReturnType<typeof scanEcucValues>,
		nodeId: string,
		session: EditorSession
	): Promise<void> {
		const entry = this.nodeEntry(model, nodeId);
		if (entry !== undefined) {
			await this.revealNode(session.document, entry, session.panel);
		}
	}

	private async followEntry(
		model: ReturnType<typeof scanEcucValues>,
		nodeId: string,
		session: EditorSession
	): Promise<void> {
		const entry = this.nodeEntry(model, nodeId);
		if (entry !== undefined) {
			await this.followReference(session.document, model, entry, session.panel);
		}
	}

	private handleEditMessage(
		message: Extract<EditorWebviewToProvider, { type: 'edit' }>,
		nodeId: string,
		session: EditorSession
	): void {
		if (typeof message.value !== 'string') {
			return;
		}
		const field = editFieldOf(message);
		const editId = editIdOf(message);
		// An unknown field is ignored rather than guessed at.
		if (!EDIT_FIELDS.includes(field)) {
			void session.panel.webview.postMessage(
				editFailureMessage(session, editId, 'the edit field is unknown')
			);
			return;
		}
		session.editChain = session.editChain
			.then(async () => {
				const outcome = await this.editField(session, nodeId, field, message.value);
				await session.panel.webview.postMessage(editResultMessage(session, editId, outcome));
				this.postDirty(session);
			})
			.catch(async (error: unknown) => {
				await session.panel.webview.postMessage(
					editFailureMessage(session, editId, describeError(error))
				);
			});
	}

	private handleStructureMessage(
		message: EditorWebviewToProvider,
		nodeId: string,
		session: EditorSession
	): void {
		if (message.type === 'delete') {
			session.editChain = session.editChain
				.then(() => this.deleteRow(session, nodeId))
				.catch(() => undefined);
		} else if (message.type === 'duplicate') {
			session.editChain = session.editChain
				.then(() => this.duplicateRow(session, nodeId))
				.catch(() => undefined);
		} else if (message.type === 'select') {
			// A click in the tree is view state the host must know too: the re-scan
			// payload carries the selection, so without this a document change would
			// move the selection back.
			this.selections.set(session.key, nodeId);
			void this.recordDetailsBaseline(session);
		}
	}

	/**
	 * Opens the custom editor for `uri` with `nodeId` selected, or moves the selection
	 * of the panel that is already showing it.
	 */
	public async selectNode(uri: vscode.Uri, nodeId: string): Promise<void> {
		const key = uri.toString();
		const panel = this.panels.get(key);
		if (panel) {
			this.selections.set(key, nodeId);
			panel.reveal();
			await panel.webview.postMessage({ type: 'select', nodeId });
			const session = this.sessions.get(key);
			if (session !== undefined) {
				await this.recordDetailsBaseline(session);
			}
			return;
		}
		this.pending.set(key, nodeId);
		await vscode.commands.executeCommand('vscode.openWith', uri, VIEW_TYPE);
	}

	/** Resolves a page's node id against the current model; a stale id yields undefined. */
	private nodeEntry(
		model: ReturnType<typeof scanEcucValues>,
		nodeId: string
	): NodeEntry | undefined {
		return buildNodeIndex(model).byId.get(nodeId);
	}

	/** Recomputes only the selected node's cross-file details after an index change. */
	private async refreshDetails(session: EditorSession): Promise<void> {
		const nodeId = this.selections.get(session.key);
		if (nodeId === undefined) {
			return;
		}
		const request = ++session.detailsRequest;
		const details = await this.computeDetails(session, nodeId);
		if (
			details === undefined ||
			request !== session.detailsRequest ||
			this.selections.get(session.key) !== nodeId
		) {
			return;
		}
		const key = detailsIdentity(nodeId, details);
		if (key === session.lastDetailsKey) {
			return;
		}
		session.lastDetailsKey = key;
		try {
			await session.panel.webview.postMessage({ type: 'details', nodeId, ...details });
		} catch {
			// The panel may dispose between the lookup and the post; details are best-effort.
		}
	}

	/** Remembers the details already carried by the posted rows for this node. */
	private async recordDetailsBaseline(session: EditorSession): Promise<void> {
		const nodeId = this.selections.get(session.key);
		if (nodeId === undefined) {
			return;
		}
		const details = await this.computeDetails(session, nodeId);
		if (details === undefined || this.selections.get(session.key) !== nodeId) {
			return;
		}
		session.lastDetailsKey = detailsIdentity(nodeId, details);
	}

	private async computeDetails(
		session: EditorSession,
		nodeId: string
	): Promise<DefinitionDetails | undefined> {
		const row = buildRows(session.model()).rows.find((candidate) => candidate.id === nodeId);
		const definitionRef = row?.definitionRef ?? '';
		if (definitionRef === '') {
			return {};
		}
		try {
			if (this.definitionSource?.definitionDetailsAsync !== undefined) {
				return await this.definitionSource.definitionDetailsAsync(definitionRef);
			}
			if (this.engine === undefined) {
				return {};
			}
			const definition = await this.engine.workspaceDefinition(definitionRef);
			if (definition !== undefined) {
				return { definition };
			}
			const count = await this.engine.workspaceDefinitionCandidateCount(definitionRef);
			return count >= 2 ? { definitionCount: count } : {};
		} catch {
			// A failed lookup keeps the previously posted details in place.
			return undefined;
		}
	}

	/**
	 * Reveals a node's range in the source without destroying the custom editor's tab.
	 * The panel's own column is passed through so the source opens
	 * beside the tree rather than beside whatever happens to be "active".
	 */
	private async revealNode(
		document: EcucDocument,
		entry: NodeEntry,
		panel: vscode.WebviewPanel
	): Promise<void> {
		await revealRangeInTextEditor(document, entry.range, { viewColumn: panel.viewColumn });
	}

	private async followReference(
		document: EcucDocument,
		model: ReturnType<typeof scanEcucValues>,
		entry: NodeEntry,
		panel: vscode.WebviewPanel
	): Promise<void> {
		if (entry.kind !== 'reference') {
			return;
		}
		const reference = entry.node as ReferenceNode;
		const raw = reference.targetRawPath ?? '';
		const workspace = await this.resolveWorkspaceTarget(document, raw, reference.targetDest);
		if (await this.followInWorkspace(document, model, raw, workspace, panel)) {
			return;
		}
		// No workspace index, or no row for the resolved range: keep the same-file behaviour.
		await this.followSameFile(document, model, reference, panel);
	}

	/** The workspace resolution for one target, when the host supplies an index. */
	private async resolveWorkspaceTarget(
		document: EcucDocument,
		raw: string,
		targetDest: string | undefined
	): Promise<ElementResolution | undefined> {
		const source = this.definitionSource;
		return source?.resolveTargetAsync?.(raw, targetDest, document.uri.toString());
	}

	/** True when the workspace resolution owns the outcome, including a refusal notice. */
	private async followInWorkspace(
		document: EcucDocument,
		model: ReturnType<typeof scanEcucValues>,
		raw: string,
		workspace: ElementResolution | undefined,
		panel: vscode.WebviewPanel
	): Promise<boolean> {
		if (workspace === undefined) {
			return false;
		}
		if (!workspace.ok) {
			await this.postStructureNotice(panel, refusalReason(workspace, raw));
			return true;
		}
		const target = await this.pickWorkspaceTarget(workspace, raw);
		if (target === undefined) {
			return true;
		}
		return this.revealWorkspaceTarget(document, model, target, panel);
	}

	/** The canonical element, or the copy the user picked from a multi-copy target. */
	private async pickWorkspaceTarget(
		resolution: Extract<ElementResolution, { ok: true }>,
		raw: string
	): Promise<IndexElement | undefined> {
		if (resolution.copies.length <= 1) {
			return resolution.element;
		}
		const items = await workspaceTargetItems(resolution.copies);
		const picked = await vscode.window.showQuickPick(items, {
			placeHolder: `Copies of "${raw}"`,
		});
		return picked?.copy;
	}

	/** True when the target was selected in this panel or opened in another editor. */
	private async revealWorkspaceTarget(
		document: EcucDocument,
		model: ReturnType<typeof scanEcucValues>,
		target: IndexElement,
		panel: vscode.WebviewPanel
	): Promise<boolean> {
		if (target.file !== document.uri.toString()) {
			await this.openElement(target, panel);
			return true;
		}
		const targetId = nodeIdForRange(buildNodeIndex(model), target.range);
		if (!targetId) {
			return false;
		}
		this.selections.set(document.uri.toString(), targetId);
		panel.reveal();
		await panel.webview.postMessage({ type: 'select', nodeId: targetId });
		return true;
	}

	/** The pre-index behaviour: resolve the reference inside this model. */
	private async followSameFile(
		document: EcucDocument,
		model: ReturnType<typeof scanEcucValues>,
		reference: ReferenceNode,
		panel: vscode.WebviewPanel
	): Promise<void> {
		const result = followReference(model, reference);
		if (!result.ok) {
			await panel.webview.postMessage({ type: 'notice', message: result.reason, kind: 'warn', scope: 'details' });
			return;
		}
		const targetId = nodeIdForRange(buildNodeIndex(model), result.range);
		if (!targetId) {
			await panel.webview.postMessage({
				type: 'notice',
				message: 'The same-file target is present but not an ECUC row.',
				kind: 'warn',
				scope: 'details',
			});
			return;
		}
		this.selections.set(document.uri.toString(), targetId);
		panel.reveal();
		await panel.webview.postMessage({ type: 'select', nodeId: targetId });
	}

	/**
	 * Opens a resolved target. An ECUC-Values target opens in this custom editor at
	 * the row; any other ARXML target opens in the text editor at its range.
	 */
	private async openElement(element: IndexElement, panel: vscode.WebviewPanel): Promise<void> {
		await this.revealRangeInTarget(vscode.Uri.parse(element.file), element.range, panel);
	}

	/**
	 * Reveals an offset range from outside the editor (e.g. the diff panel). ECUC
	 * targets open in the custom editor at the node; other targets use the text editor.
	 */
	public async revealRange(uri: vscode.Uri, range: { start: number; end: number }): Promise<void> {
		await this.revealRangeInTarget(uri, range);
	}

	/**
	 * Handles a reveal from the text-editor helpers: select the node when the custom
	 * editor is already open, or when the target is too large for a TextDocument.
	 */
	public async revealOpenOrLarge(uri: vscode.Uri, range: { start: number; end: number }): Promise<boolean> {
		const disk = await readDiskDocument(uri);
		if (disk === undefined || disk.sizeBytes <= TEXT_DOCUMENT_SYNC_LIMIT_BYTES) {
			return false;
		}
		if (!isEcucValues(disk.text, uri.fsPath)) {
			return false;
		}
		await this.revealRange(uri, range);
		return true;
	}

	/**
	 * Reveals an offset range without requiring a `TextDocument`. ECUC bytes are read
	 * with `workspace.fs`, so a target above the 50 MB text-document limit still opens
	 * in the custom editor at its node.
	 */
	private async revealRangeInTarget(
		uri: vscode.Uri,
		range: { start: number; end: number },
		panel?: vscode.WebviewPanel
	): Promise<void> {
		const text = await readTextIfReadable(uri);
		const targetId = text === undefined ? undefined : ecucNodeId(text, uri, range);
		if (targetId !== undefined) {
			await this.selectNode(uri, targetId);
			return;
		}
		const targetDocument = await vscode.workspace.openTextDocument(uri);
		await revealRangeInTextEditor(targetDocument, range, { viewColumn: panel?.viewColumn });
	}

	/** Lists every indexed reference that resolves to the selected module/container. */
	private async findReferences(
		document: EcucDocument,
		entry: NodeEntry | undefined,
		panel: vscode.WebviewPanel
	): Promise<void> {
		const targetEntry = await this.requireReferenceEntry(entry, panel);
		if (targetEntry === undefined) {
			return;
		}
		const lookup = this.referenceLookup();
		if (lookup === undefined) {
			await this.postStructureNotice(panel, 'The workspace index is unavailable; no cross-file references to list.');
			return;
		}
		const references = await lookup(indexedTarget(document, targetEntry));
		const picked = await this.pickReferences(references, targetEntry.label, panel);
		if (picked === undefined) {
			return;
		}
		await this.revealRangeInTarget(
			vscode.Uri.parse(picked.reference.file),
			picked.reference.range,
			panel
		);
	}

	/** The entry when it can carry references; otherwise the Details notice was posted. */
	private async requireReferenceEntry(
		entry: NodeEntry | undefined,
		panel: vscode.WebviewPanel
	): Promise<(NodeEntry & { path: string }) | undefined> {
		if (!isReferenceTarget(entry)) {
			await this.postStructureNotice(panel, 'Find references needs a module or container with an AR path.');
			return undefined;
		}
		return entry;
	}

	/** The index's reference lookup bound to its service, or nothing when unavailable. */
	private referenceLookup(): ReferenceLookup | undefined {
		const source = this.definitionSource;
		return source?.referencesForAsync?.bind(source);
	}

	/** Shows the reference list and opens the chosen range. */
	private async pickReferences(
		references: readonly IndexReference[],
		label: string,
		panel: vscode.WebviewPanel
	): Promise<PickedReference | undefined> {
		if (references.length === 0) {
			await this.postStructureNotice(panel, `No references found for "${label}".`);
			return undefined;
		}
		const texts = new Map<string, string>();
		const items: Array<vscode.QuickPickItem & { reference: IndexReference }> = [];
		for (const reference of references) {
			items.push(referenceItem(reference, await textForLabel(texts, reference.file)));
		}
		const picked = await vscode.window.showQuickPick(items, {
			placeHolder: `References to "${label}"`,
			matchOnDescription: true,
			matchOnDetail: true,
		});
		if (picked === undefined) {
			return undefined;
		}
		return { reference: picked.reference };
	}

	/**
	 * Delete one container/parameter after a modal confirmation. The plan is built
	 * against the current bytes; a refusal never writes and reports in Details.
	 */
	private async deleteRow(session: EditorSession, nodeId: string): Promise<void> {
		const text = session.document.text;
		const plan = planDelete(scanEcucValues(text), text, nodeId);
		if (!plan.ok) {
			await this.postStructureNotice(session.panel, plan.reason);
			return;
		}
		if (!(await confirmDelete(plan))) {
			return;
		}
		await this.applyStructure(session, plan.record);
	}

	/** Applies a structural record and reports a refusal in Details. */
	private async applyStructure(session: EditorSession, record: StructureEditRecord): Promise<void> {
		const plan = planStructureEdit(session.document.text, record);
		if (!plan.ok) {
			await this.postStructureNotice(session.panel, plan.reason);
			return;
		}
		await this.applyBufferEdits(session, [plan.edit]);
	}

	/**
	 * Duplicate one container/parameter after a modal confirmation. A container also
	 * asks for a unique short name first; a parameter keeps its DEFINITION-REF, which
	 * is the AUTOSAR multi-instance shape.
	 */
	private async duplicateRow(session: EditorSession, nodeId: string): Promise<void> {
		const initialText = session.document.text;
		const initial = planDuplicate(scanEcucValues(initialText), initialText, nodeId);
		if (!initial.ok) {
			await this.postStructureNotice(session.panel, initial.reason);
			return;
		}
		const name = await this.duplicateNameFor(session.document, nodeId, initial.record.duplicateName);
		if (name === null) {
			return;
		}
		await this.confirmDuplicate(session, nodeId, name);
	}

	/** The chosen duplicate name, `undefined` for a parameter, or `null` when cancelled. */
	private async duplicateNameFor(
		document: EcucDocument,
		nodeId: string,
		suggested: string | undefined
	): Promise<string | null | undefined> {
		if (suggested === undefined) {
			return undefined;
		}
		const chosen = await vscode.window.showInputBox({
			prompt: 'New short name for the duplicate',
			value: suggested,
			validateInput: (value) => duplicateNameRefusal(scanEcucValues(document.text), nodeId, value),
		});
		return chosen === undefined ? null : chosen.trim();
	}

	/** Re-plans against the current bytes, confirms the modal, then writes. */
	private async confirmDuplicate(
		session: EditorSession,
		nodeId: string,
		name: string | undefined
	): Promise<void> {
		const text = session.document.text;
		const plan = planDuplicate(scanEcucValues(text), text, nodeId, name);
		if (!plan.ok) {
			await this.postStructureNotice(session.panel, plan.reason);
			return;
		}
		if (!(await confirmDuplicateWrite(plan.label, name))) {
			return;
		}
		await this.applyStructure(session, plan.record);
	}

	private async postStructureNotice(panel: vscode.WebviewPanel, message: string): Promise<void> {
		await panel.webview.postMessage({
			type: 'notice',
			message,
			kind: 'warn',
			scope: 'details',
		});
	}

	/**
	 * The write path: validate against a fresh scan, refuse with a `notice` and no
	 * mutation, or apply exactly one edit to the buffer. A refusal carries
	 * `inline: true`: the details panel shows it beside the field, and the page keeps
	 * it out of the toolbar notice unless that panel is hidden.
	 *
	 * A container rename changes the path-based id the panel is selected by, so the
	 * predicted id is stored **before** the write: the row push that follows then
	 * already carries the surviving id. A refusal restores the previous selection
	 * entry, so a refused edit cannot move the selection on its own.
	 *
	 * The refresh after a successful write is `afterBufferChange`: one engine patch or
	 * one full re-scan, never both for a single change.
	 */
	private async editField(
		session: EditorSession,
		nodeId: string,
		field: EditField,
		value: string
	): Promise<EditOutcome> {
		if (this.canUseEngine(session)) {
			return this.editFieldThroughEngine(session, session.engineDocId, nodeId, field, value);
		}
		return this.editFieldLegacy(session, nodeId, field, value);
	}

	private canUseEngine(
		session: EditorSession | undefined
	): session is EditorSession & { engineDocId: number } {
		return session !== undefined && session.engineDocId !== undefined && this.engine !== undefined;
	}

	/** The TypeScript write path: plan against a fresh scan, then apply to the buffer. */
	private async editFieldLegacy(
		session: EditorSession,
		nodeId: string,
		field: EditField,
		value: string
	): Promise<EditOutcome> {
		const text = session.document.text;
		const plan = planFieldEdit(scanEcucValues(text), text, nodeId, field, value);
		if (!plan.ok) {
			await postInlineNotice(session.panel, plan.reason);
			return { ok: false, reason: plan.reason };
		}
		const resolved = resolveEdit(text, plan.record);
		if (!resolved.ok) {
			return this.refusePlannedEdit(session, resolved.reason);
		}
		return this.applyRange(
			session,
			nodeId,
			resolved.range,
			plan.record.oldText,
			resolved.newText,
			plan.nextNodeId
		);
	}

	/**
	 * The engine plans against the retained model, so the host neither re-scans to find
	 * the region nor re-scans to apply it: the plan carries the span and the bytes it
	 * expects, which the host verifies before applying to the buffer.
	 */
	private async editFieldThroughEngine(
		session: EditorSession,
		docId: number,
		nodeId: string,
		field: EditField,
		value: string
	): Promise<EditOutcome> {
		const planned = await this.requirePlan(session, docId, nodeId, field, value);
		if (planned.plan === undefined) {
			return { ok: false, reason: planned.reason };
		}
		return this.applyPlannedEdit(session, nodeId, planned.plan);
	}

	/** The engine's plan, or a refusal reason after explaining it inline. */
	private async requirePlan(
		session: EditorSession,
		docId: number,
		nodeId: string,
		field: EditField,
		value: string
	): Promise<{ plan?: EngineEditPlan; reason?: string }> {
		const engine = this.engine;
		if (engine === undefined) {
			return { reason: 'the engine is not available' };
		}
		try {
			return acceptPlan(session.panel, await engine.planEdit(docId, planRequest(field, nodeId, value)));
		} catch (error) {
			this.noteEngineQuarantine(session);
			throw error;
		}
	}

	/** Verifies the planned bytes and applies them to the buffer in one change. */
	private async applyPlannedEdit(
		session: EditorSession,
		nodeId: string,
		plan: EngineEditPlan
	): Promise<EditOutcome> {
		const record = plan.record;
		if (record === undefined) {
			return { ok: false, reason: 'the edit was refused' };
		}
		return this.applyRange(
			session,
			nodeId,
			record.range,
			record.oldText,
			record.newText,
			plan.nextNodeId
		);
	}

	/** One verified span into the buffer, with the selection rolled back on failure. */
	private async applyRange(
		session: EditorSession,
		nodeId: string,
		range: { start: number; end: number },
		oldText: string,
		newText: string,
		nextNodeId: string | undefined
	): Promise<EditOutcome> {
		if (session.document.slice(range.start, range.end) !== oldText) {
			return this.refusePlannedEdit(session, 'the file changed since the value was read; try again');
		}
		const previous = this.selections.get(session.key);
		this.rememberPredictedId(session.key, nodeId, nextNodeId);
		try {
			await this.applyBufferEdits(session, [{ start: range.start, end: range.end, text: newText }]);
		} catch {
			this.restoreSelection(session.key, previous);
			return this.refusePlannedEdit(session, 'the edit span moved before it could be applied');
		}
		return { ok: true, nextNodeId: changedNodeId(nodeId, nextNodeId) };
	}

	private async refusePlannedEdit(session: EditorSession, reason: string): Promise<EditOutcome> {
		await postInlineNotice(session.panel, reason);
		return { ok: false, reason };
	}

	/** Opens the document and accepts the handle only when the text did not move. */
	private async openInEngine(
		engine: CoreEngine,
		session: EditorSession,
		version: number,
		options: EngineRowOptions
	): Promise<void> {
		const docId = await engine.openDocument(session.document.uri.toString(), () => session.document.text, options);
		// The text moved while the engine was parsing: its baseline is stale, so the
		// TypeScript path stays in charge for this panel.
		if (session.document.version !== version) {
			await engine.closeDocument(docId);
			return;
		}
		session.engineDocId = docId;
		session.quarantined = false;
	}

	/** The session whose engine document can answer rows, if one is open. */
	private activeEngineSession(session: EditorSession | undefined): EditorSession | undefined {
		if (session === undefined) {
			return undefined;
		}
		if (session.engineDocId === undefined || this.engine === undefined) {
			return undefined;
		}
		return session;
	}

	private async openEngineDocument(session: EditorSession): Promise<void> {
		const engine = this.engine;
		if (engine === undefined || session.quarantined || session.released) {
			return;
		}
		const settings = editorSettings();
		const conditions = Object.fromEntries(this.conditionValues());
		const version = session.document.version;
		let restarted = false;
		for (;;) {
			try {
				await this.openInEngine(engine, session, version, {
					sort: settings.sort,
					sortExcept: settings.sortExcept,
					conditions
				});
				if (session.released) {
					const docId = session.engineDocId;
					session.engineDocId = undefined;
					if (docId !== undefined) {
						await engine.closeDocument(docId).catch(() => undefined);
					}
					return;
				}
				session.push();
				return;
			} catch (error) {
				if (!restarted && (await this.isEngineUnavailable(engine, error))) {
					restarted = true;
					try {
						await engine.restart?.();
					} catch {
						// The retry below reports the failure, or it quarantines.
					}
					if (!session.released && !session.quarantined) {
						continue;
					}
				}
				session.engineDocId = undefined;
				if (!session.released) {
					this.noteEngineQuarantine(session);
				}
				return;
			}
		}
	}

	/** True when the engine refused the open or reports a failed process that `restart()` revives. */
	private async isEngineUnavailable(engine: CoreEngine, error: unknown): Promise<boolean> {
		if (
			error instanceof Error &&
			'code' in error &&
			(error as { code?: unknown }).code === 'unavailable'
		) {
			return true;
		}
		if (engine.health === undefined) {
			return false;
		}
		try {
			return (await engine.health()).state === 'failed';
		} catch {
			return false;
		}
	}

	/**
	 * A crash is only reported once per document. The document stays readable through
	 * the TypeScript path; Reload clears the supervisor quarantine and tries again.
	 */
	private noteEngineQuarantine(session: EditorSession): EngineQuarantine | undefined {
		if (session.quarantined) {
			return undefined;
		}
		const quarantine = this.engine?.quarantineFor?.(session.document.uri.toString());
		if (quarantine === undefined) {
			return undefined;
		}
		session.quarantined = true;
		session.engineDocId = undefined;
		const name = path.basename(session.document.uri.fsPath);
		const message =
			`The Rust engine crashed while processing "${name}": ${quarantine.reason}. ` +
			'This document is quarantined and stays readable; Reload to try it again. ' +
			'Other documents keep using the engine.';
		void session.panel.webview.postMessage({ type: 'notice', message, kind: 'warn' });
		void vscode.window.showWarningMessage(message, 'Reload').then((choice) => {
			if (choice === 'Reload') {
				void this.reloadQuarantinedDocument(session);
			}
		});
		return quarantine;
	}

	private async announceReopened(session: EditorSession): Promise<void> {
		if (session.engineDocId === undefined) {
			return;
		}
		const name = path.basename(session.document.uri.fsPath);
		await session.panel.webview.postMessage({
			type: 'notice',
			message: `"${name}" is back in the Rust engine.`,
			kind: 'info'
		});
	}

	private async reloadQuarantinedDocument(session: EditorSession): Promise<void> {
		const engine = this.engine;
		if (engine === undefined) {
			return;
		}
		if (!session.quarantined) {
			return;
		}
		const health = await engine.health?.();
		if (health?.state === 'failed') {
			try {
				await engine.restart?.();
			} catch {
				return;
			}
		}
		engine.clearQuarantine?.(session.document.uri.toString());
		session.quarantined = false;
		session.engineDocId = undefined;
		await this.openEngineDocument(session);
		await this.announceReopened(session);
	}

	/**
	 * Applies one accepted edit to the buffer and publishes it as a VS Code edit
	 * event, so the platform's undo stack (and the native dirty dot) see the change.
	 */
	private async applyBufferEdits(
		session: EditorSession,
		edits: readonly EcucTextEdit[]
	): Promise<void> {
		const backward = session.document.applyEdits(edits);
		if (backward.length === 0) {
			return;
		}
		const group: EditGroup = { forward: edits, backward, version: session.document.version };
		this.changeEmitter.fire({
			document: session.document,
			undo: () => this.undoGroup(session, group),
			redo: () => this.redoGroup(session, group)
		});
		await this.afterBufferChange(session, edits);
	}

	/** VS Code's undo callback: refuse a group from before a restore/reload. */
	private undoGroup(session: EditorSession, group: EditGroup): Promise<void> {
		if (session.document.version !== group.version) {
			return Promise.resolve();
		}
		session.document.applyEdits(group.backward);
		group.undoneVersion = session.document.version;
		return this.afterBufferChange(session, group.backward);
	}

	/** VS Code's redo callback: only the immediately undone group is valid. */
	private redoGroup(session: EditorSession, group: EditGroup): Promise<void> {
		if (session.document.version !== group.undoneVersion) {
			return Promise.resolve();
		}
		session.document.applyEdits(group.forward);
		group.version = session.document.version;
		group.undoneVersion = undefined;
		return this.afterBufferChange(session, group.forward);
	}

	/**
	 * One accepted buffer change: the engine or full re-scan, then the dirty flag.
	 * The edit event is fired by the caller; undo/redo callbacks must not fire again.
	 */
	private async afterBufferChange(
		session: EditorSession,
		changes: readonly EcucTextEdit[]
	): Promise<void> {
		const patch = await this.patchFor(session, changes);
		session.indexStable = isParameterValuePatch(patch);
		if (patch === undefined) {
			session.rescan();
			return;
		}
		if (patch.reparse === 'full') {
			if (!session.reparseLogged) {
				session.reparseLogged = true;
				const reason = patch.reparseReason ?? 'unknown';
				this.log(
					`[boot] ${path.basename(session.document.uri.fsPath)} reparse: full (${reason})`
				);
			}
			session.rescan();
			return;
		}
		// Patches from older engines have no reparse field; keep the full fallback for them.
		if (patch.structural && patch.reparse !== 'local') {
			session.rescan();
			return;
		}
		session.state.stale = true;
		await session.panel.webview.postMessage({
			type: 'documentPatch',
			patch,
			revision: session.document.version,
			dirty: session.document.dirty
		});
		// An undo or revert arrives here too, so the `â€¢` follows this change.
		this.updateTitle(session);
	}

	/** The engine's row patch for one buffer change, or `undefined` when it cannot answer. */
	private async patchFor(
		session: EditorSession,
		changes: readonly EcucTextEdit[]
	): Promise<EngineRowPatch | undefined> {
		const engine = this.engine;
		const docId = session.engineDocId;
		if (engine === undefined || docId === undefined) {
			return undefined;
		}
		try {
			return await engine.updateDocument(docId, changes);
		} catch {
			this.noteEngineQuarantine(session);
			return undefined;
		}
	}

	/** Closes and re-opens the engine document after a revert replaced the buffer. */
	private async reloadEngineDocument(session: EditorSession): Promise<void> {
		const engine = this.engine;
		if (engine === undefined) {
			return;
		}
		if (session.engineDocId !== undefined) {
			await engine.closeDocument(session.engineDocId);
			session.engineDocId = undefined;
		}
		session.quarantined = false;
		await this.openEngineDocument(session);
	}

	/** Stores the post-write id a rename predicts, so the panel stays on the node. */
	private rememberPredictedId(key: string, nodeId: string, nextNodeId: string | undefined): void {
		if (nextNodeId !== undefined && nextNodeId !== nodeId) {
			this.selections.set(key, nextNodeId);
		}
	}

	private restoreSelection(key: string, previous: string | undefined): void {
		if (previous === undefined) {
			this.selections.delete(key);
		} else {
			this.selections.set(key, previous);
		}
	}
}

function moveEntry<K, V>(map: Map<K, V>, oldKey: K, newKey: K, value: V | undefined): void {
	if (value !== undefined) {
		map.set(newKey, value);
	}
}

async function readTextIfReadable(uri: vscode.Uri): Promise<string | undefined> {
	const disk = await readDiskDocument(uri);
	return disk?.text;
}

function ecucNodeId(text: string, uri: vscode.Uri, range: { start: number; end: number }): string | undefined {
	if (!isEcucValues(text, uri.fsPath)) {
		return undefined;
	}
	return nodeIdForRange(buildNodeIndex(scanEcucValues(text)), range);
}

async function readDiskDocument(
	uri: vscode.Uri
): Promise<{ text: string; encoding: DetectedEncoding; sizeBytes: number } | undefined> {
	try {
		const bytes = await vscode.workspace.fs.readFile(uri);
		const encoding = detectEcucEncoding(bytes);
		return { text: decodeEcucBytes(bytes, encoding), encoding, sizeBytes: bytes.length };
	} catch {
		return undefined;
	}
}

async function writeDocumentBytes(document: EcucDocument, destination: vscode.Uri): Promise<boolean> {
	const bytes = document.encode();
	if (bytes === undefined) {
		void vscode.window.showWarningMessage(
			`Cannot encode "${path.basename(document.uri.fsPath)}" as ${document.encoding.label}.`
		);
		return false;
	}
	const version = document.version;
	await vscode.workspace.fs.writeFile(destination, bytes);
	if (document.version === version) {
		document.markSaved(bytes.length);
	}
	return true;
}

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** The accepted plan, or a refusal reason after showing it beside the field. */
async function acceptPlan(
	panel: vscode.WebviewPanel,
	plan: EngineEditPlan
): Promise<{ plan?: EngineEditPlan; reason?: string }> {
	if (plan.ok && plan.record !== undefined) {
		return { plan };
	}
	const reason = plan.reason ?? 'the edit was refused';
	await postInlineNotice(panel, reason);
	return { reason };
}

/** The protocol shape for one edit request. */
function planRequest(field: EditField, nodeId: string, value: string): EngineEditRequest {
	return field === 'value' ? { kind: 'value', nodeId, value } : { kind: 'field', nodeId, field, value };
}

/** True for the two document-history commands the page may forward. */
function isHistoryCommand(type: EditorWebviewToProvider['type']): boolean {
	return type === 'undo' || type === 'redo';
}

/** The field an edit targets; absent means the parameter `<VALUE>`. */
function editFieldOf(message: Extract<EditorWebviewToProvider, { type: 'edit' }>): EditField {
	return message.field ?? 'value';
}

/** The page's edit id, or 0 when it sent none. */
function editIdOf(message: Extract<EditorWebviewToProvider, { type: 'edit' }>): number {
	return typeof message.editId === 'number' ? message.editId : 0;
}

/** One successful `editResult`; optional fields stay absent rather than undefined. */
function editResultMessage(
	session: EditorSession,
	editId: number,
	outcome: EditOutcome
): { type: 'editResult'; editId: number; ok: boolean; reason?: string; nextNodeId?: string; revision: number } {
	return {
		type: 'editResult',
		editId,
		ok: outcome.ok,
		...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
		...(outcome.nextNodeId === undefined ? {} : { nextNodeId: outcome.nextNodeId }),
		revision: session.document.version
	};
}

/** One refused or failed `editResult`. */
function editFailureMessage(
	session: EditorSession,
	editId: number,
	reason: string
): { type: 'editResult'; editId: number; ok: false; reason: string; revision: number } {
	return {
		type: 'editResult',
		editId,
		ok: false,
		reason,
		revision: session.document.version
	};
}

/** The TypeScript plan for a value or one of the other editable fields. */
function planFieldEdit(
	model: ReturnType<typeof scanEcucValues>,
	text: string,
	nodeId: string,
	field: EditField,
	value: string
): EditPlan {
	return field === 'value'
		? buildEdit(model, text, nodeId, value)
		: buildFieldEdit(model, text, nodeId, field, value);
}

/** The id the page should follow after a write; absent when it did not change. */
function changedNodeId(nodeId: string, nextNodeId: string | undefined): string | undefined {
	return nextNodeId === nodeId ? undefined : nextNodeId;
}

/** The user-facing summary of ignored condition names, first five then a count. */
function invalidConditionsText(invalid: readonly string[]): string {
	const names = invalid.slice(0, 5).join(', ');
	const more = invalid.length > 5 ? ` and ${invalid.length - 5} more` : '';
	return `Ignored ${invalid.length} invalid condition name${invalid.length === 1 ? '' : 's'}: ${names}${more}.`;
}

/** The page's node id, when the message carries one. */
function messageNodeId(message: EditorWebviewToProvider): string | undefined {
	return 'nodeId' in message && typeof message.nodeId === 'string' ? message.nodeId : undefined;
}

/** The messages that navigate the source editor or the reference list. */
function isNavigationMessage(message: EditorWebviewToProvider): message is NavigationMessage {
	return message.type === 'reveal' || message.type === 'follow' || message.type === 'references';
}

/** True for a row that can carry an AR path and therefore have references. */
function isReferenceTarget(entry: NodeEntry | undefined): entry is NodeEntry & { path: string } {
	return entry !== undefined && entry.path !== undefined;
}

/** The index element shape a row contributes to `referencesFor`. */
function indexedTarget(document: { uri: vscode.Uri }, entry: NodeEntry & { path: string }): IndexElement {
	return {
		kind: entry.kind === 'module' ? 'module' : 'container',
		path: entry.path,
		file: document.uri.toString(),
		range: entry.range,
	};
}

async function workspaceTargetItems(
	copies: readonly IndexElement[]
): Promise<Array<vscode.QuickPickItem & { copy: IndexElement }>> {
	const items: Array<vscode.QuickPickItem & { copy: IndexElement }> = [];
	const texts = new Map<string, string>();
	for (const copy of copies) {
		items.push({
			label: copyLabel(copy.file, copy.range.start, await textForLabel(texts, copy.file)),
			copy,
		});
	}
	return items;
}

function copyLabel(file: string, offset: number, text: string | undefined): string {
	const name = path.basename(vscode.Uri.parse(file).fsPath);
	if (text === undefined) {
		return `${name} (large file)`;
	}
	return `${name}:${new LineIndex(text).positionAt(offset).line + 1}`;
}

/** The target text for a reference line label; a read failure still lists the file. */
async function textForLabel(texts: Map<string, string>, file: string): Promise<string | undefined> {
	const known = texts.get(file);
	if (known !== undefined) {
		return known;
	}
	try {
		const bytes = await vscode.workspace.fs.readFile(vscode.Uri.parse(file));
		const text = decodeEcucBytes(bytes);
		texts.set(file, text);
		return text;
	} catch {
		return undefined;
	}
}

/** One quick-pick item for a cross-file reference. */
function referenceItem(
	reference: IndexReference,
	text: string | undefined
): vscode.QuickPickItem & { reference: IndexReference } {
	return {
		label: copyLabel(reference.file, reference.range.start, text),
		description: reference.definitionRef ?? reference.targetRawPath ?? '',
		detail: reference.sourcePath,
		reference,
	};
}

/** A follow refusal in the user's terms; never exposes an internal enum. */
function refusalReason(resolution: Extract<ElementResolution, { ok: false }>, rawPath: string): string {
	switch (resolution.reason) {
		case 'absent':
			return `No workspace target for "${rawPath}".`;
		case 'ambiguous':
			return `Target "${rawPath}" is ambiguous; no file was opened.`;
		case 'dest-mismatch':
			return `Target "${rawPath}" is a ${resolution.actualKind}, not the type the reference expects.`;
	}
}

/** The condition entries a store holds, or none when the provider runs without one. */
function storedConditionEntries(store?: ConditionValueStore): ConditionEntry[] {
	return store?.load() ?? [];
}

/** The explicit extension root, the packaged one, or the built output's parent. */
function resolvedExtensionUri(explicit?: vscode.Uri): vscode.Uri {
	return explicit ?? packagedExtensionUri() ?? vscode.Uri.file(path.join(__dirname, '..'));
}

function packagedExtensionUri(): vscode.Uri | undefined {
	return vscode.extensions.getExtension('deviousprophet.vscode-arxml-scope')?.extensionUri;
}

/** A Details notice shown beside the edited field rather than only in the toolbar. */
async function postInlineNotice(panel: vscode.WebviewPanel, message: string): Promise<void> {
	await panel.webview.postMessage({ type: 'notice', message, kind: 'warn', inline: true, scope: 'details' });
}

async function confirmDelete(plan: { label: string; descendants: number }): Promise<boolean> {
	const answer = await vscode.window.showWarningMessage(
		`Delete "${plan.label}"?${deletedDescendants(plan.descendants)} You can undo with Ctrl+Z.`,
		{ modal: true },
		'Delete'
	);
	return answer === 'Delete';
}

function deletedDescendants(count: number): string {
	if (count === 0) {
		return '';
	}
	return ` Its ${count} descendant${count === 1 ? '' : 's'} will also be deleted.`;
}

async function confirmDuplicateWrite(label: string, name: string | undefined): Promise<boolean> {
	const message = name === undefined ? `Duplicate parameter "${label}"?` : `Duplicate "${label}" as "${name}"?`;
	const answer = await vscode.window.showWarningMessage(
		`${message} You can undo with Ctrl+Z.`,
		{ modal: true },
		'Duplicate'
	);
	return answer === 'Duplicate';
}


function bootElapsed(session: EditorSession | undefined): string {
	return session === undefined ? '' : ` after ${Date.now() - session.bootStart}ms`;
}

function bootMessage(name: string, phase: 'script' | 'ready', elapsed: string): string {
	return phase === 'script'
		? `"${name}" opened, but the ECUC editor page did not start${elapsed}. Run "Developer: Open Webview Developer Tools" to see the error.`
		: `"${name}" opened, but the ECUC editor is still starting${elapsed}.`;
}

function bootActions(phase: 'script' | 'ready'): string[] {
	return phase === 'script' ? ['Reload Editor', 'Open Developer Tools'] : ['Reload Editor'];
}
