/**
 * The engine seam between the VS Code host and the Rust core process.
 *
 * There is no TypeScript core fallback and no embedded engine: the Rust engine is a
 * standalone process, and the host is a client. This module owns the contract the
 * rest of the host codes against.
 *
 * Pure: no `vscode` import and no DOM.
 */
import type { DiffDocument, DiffRow, DiffSummary } from '../../core/diff/diffModel';
import type { DiffPatch } from '../../core/diff/diffPatch';
import type { CopyPlan, CopyRange, MissingAncestor } from '../../core/copy/copyTypes';
import type {
	DiffFindResult,
	FindOptions,
	FindResult,
	ReplaceRequest,
	ReplaceResult
} from '../../core/searchModel';
import type { EcucRow } from '../../core/ecuc/renderRows';
import type {
	DefinitionInfo,
	FileIndex,
	IndexDefinition,
	IndexElement,
	IndexReference,
	IndexStats
} from '../../core/index/indexModel';
import type { ElementResolution } from '../../core/index/workspaceView';
import type { Range } from '../../core/ecuc/model';
import { EXPECTED_PROTOCOL, EngineError, type EngineClient, type WorkPriority } from './engineClient';
import type { EngineHealth, EngineStateListener } from './engineHealth';

export { EXPECTED_PROTOCOL };

type EngineKind = 'rust';

/** One document's row options; the engine must build the same rows the page shows. */
export interface EngineRowOptions {
	sort: 'all' | 'declaration';
	sortExcept: readonly string[];
	conditions?: Record<string, string | number | boolean>;
}

/** One validated edit, ready for the host to apply as a `WorkspaceEdit`. */
export interface EngineEditPlan {
	ok: boolean;
	record?: {
		nodeId: string;
		region: string;
		/** The UTF-16 span to replace. */
		range: { start: number; end: number };
		oldText: string;
		newText: string;
	};
	nextNodeId?: string;
	reason?: string;
}

/** A contiguous row replacement in display order. */
export interface EngineRowPatch {
	at: number;
	remove: number;
	rows: EcucRow[];
	/** False when rows did not shift, so the page can replace them in place. */
	structural: boolean;
	/** Additive protocol metadata: the engine's localized path or its full fallback. */
	reparse?: 'full' | 'local';
	/** Why the engine took its full rescan path; absent on localized patches. */
	reparseReason?: string;
}

/**
 * True when the patch only changed parameter values. Paths, names, definition refs and
 * reference targets cannot change, so the file's index projection is untouched.
 */
export function isParameterValuePatch(patch: EngineRowPatch | undefined): boolean {
	return patch !== undefined && !patch.structural && patch.rows.every((row) => row.kind === 'parameter');
}

/** One compared document: its engine handle plus the pane label. */
export interface EngineDiffSide {
	docId: number;
	name: string;
	path: string;
}

export interface EngineDiffOptions {
	semanticMatching?: boolean;
	/** Deterministic scored-pair cap; tests set it, the host never does. */
	semanticPairBudget?: number;
}

/** The text change one copy applied, in UTF-16 offsets. */
export interface EngineDiffEdit {
	side: 'left' | 'right';
	start: number;
	end: number;
	text: string;
}

/** The engine's patch is the same shape the host and page apply. */
type EngineDiffPatch = DiffPatch;

export interface EngineDiffPatchResult {
	patch?: EngineDiffPatch;
	/** Why the engine cannot patch; the host rebuilds instead. */
	reason?: string;
}

export interface EngineTextChange {
	start: number;
	end: number;
	text: string;
}

type EngineCopyRange = CopyRange;

/** One missing container the copy must synthesize around the element. */
type EngineMissingAncestor = MissingAncestor;

/** One merge-mode arrow, addressed by the engine's document ids. */
export interface EngineCopyRequest {
	kind: 'copy' | 'delete';
	targetDocId: number;
	sourceDocId?: number;
	source?: EngineCopyRange;
	target?: EngineCopyRange;
	anchorAfter?: EngineCopyRange;
	anchorBefore?: EngineCopyRange;
	ancestors?: EngineMissingAncestor[];
}

export type EngineCopyPlan = CopyPlan;

/** A document the supervisor stopped sending after it crashed the engine process. */
export interface EngineQuarantine {
	uri: string;
	reason: string;
}

/**
 * Reads the host's current text for a document. The engine calls it on open and on
 * every replay after a restart, so the supervisor never keeps a second full text.
 */
export type EngineTextSource = () => string;

/** The engine's acknowledgement of one `text.open` version. */
export interface EngineTextDocument {
	version: number;
	ecuc: boolean;
}

/** One reference token as the engine reports it. */
export interface EngineTextToken {
	kind: 'definition' | 'target';
	rawPath: string;
	dest?: string;
	range: Range;
}

/** The tightest ECUC node at an offset, used for references on an element name. */
export interface EngineTextElement {
	kind: string;
	path?: string;
	range: Range;
}

export interface EngineTextTokenAnswer {
	token: EngineTextToken | null;
	element: EngineTextElement | null;
}

export interface EngineTextSymbol {
	name: string;
	detail?: string;
	kind: 'module' | 'container' | 'parameter' | 'reference';
	range: Range;
	selectionRange: Range;
	children: EngineTextSymbol[];
}

export interface EngineTextLink {
	range: Range;
	target: { file: string; range: Range };
	tooltip: string;
}

export interface EngineTextHover {
	markdown: string;
	range: Range;
}

/** One parsed `doc.rows` chunk delivered before the stream finishes. */
export interface EngineRowChunk {
	rows: EcucRow[];
	total?: number;
	last: boolean;
}

export interface CoreEngine {
	readonly kind: EngineKind;
	/** The protocol version the running engine reported during the handshake. */
	readonly protocol: number;
	/** Opens one document handle; the engine keeps the text, the model and the rows. */
	openDocument(uri: string, readText: EngineTextSource, options: EngineRowOptions): Promise<number>;
	planEdit(docId: number, request: EngineEditRequest): Promise<EngineEditPlan>;
	/** Applies text changes; `patch` is absent when the answer was not a row patch. */
	updateDocument(docId: number, edits: readonly EngineTextChange[]): Promise<EngineRowPatch | undefined>;
	/** The document's full row store, with definition metadata from the engine workspace. */
	documentRows(
		docId: number,
		options: EngineRowOptions,
		onChunk?: (chunk: EngineRowChunk) => void
	): Promise<EcucRow[]>;
	/** The workspace-index projection for an open document, built without re-reading XML. */
	indexProjection?(docId: number, file: string): Promise<FileIndex>;
	/** The projection for an open document selected by its URI. */
	projectionFor?(uri: string): Promise<FileIndex | undefined>;
	/** Parses one supplied text and answers its engine projection. */
	loadWorkspace(uri: string, text: string, priority?: WorkPriority): Promise<FileIndex>;
	/** Parses one text without changing the engine workspace index. */
	parseWorkspaceFile(uri: string, text: string): Promise<FileIndex>;
	/** Restores cached projections into the engine workspace without text. */
	upsertWorkspace(files: readonly FileIndex[]): Promise<void>;
	/** Parses one batch of supplied texts; `reset` clears the workspace first. */
	loadWorkspaceMany(
		files: readonly { uri: string; text: string }[],
		reset: boolean,
		priority?: WorkPriority
	): Promise<FileIndex[]>;
	/** The engine workspace as a read-only `FileIndex[]` projection. */
	workspaceSnapshot(): Promise<FileIndex[]>;
	/** Removes one file's contribution from the engine's workspace index. */
	removeWorkspace(uri: string): Promise<void>;
	/** The engine's workspace statistics. */
	workspaceStats(): Promise<IndexStats>;
	/** One element by AR path in the engine's workspace index. */
	workspaceElement(path: string): Promise<IndexElement | undefined>;
	/** Copy-aware target resolution in the engine's workspace index. */
	resolveWorkspaceTarget(
		targetPath: string,
		targetDest?: string,
		sourceFile?: string
	): Promise<ElementResolution>;
	/** References that resolve to the given element. */
	workspaceReferencesFor(target: IndexElement): Promise<IndexReference[]>;
	/** The row definition for a definition reference. */
	workspaceDefinition(definitionRef: string): Promise<DefinitionInfo | undefined>;
	/** The raw definition entry for an AR path. */
	workspaceDefinitionEntry(rawPath: string): Promise<IndexDefinition | undefined>;
	/** The number of definitions an ambiguous definition reference matches. */
	workspaceDefinitionCandidateCount(rawPath: string): Promise<number>;
	/** Elements and references whose definition resolves to the given definition. */
	workspaceDefinitionUsers(
		definitionPath: string
	): Promise<Array<IndexElement | IndexReference>>;
	/** Opens (or replaces) the engine's cached text document for one version. */
	openText(uri: string, version: number, text: string): Promise<EngineTextDocument>;
	/** Drops the cached text document for `uri`. */
	closeText(uri: string): Promise<void>;
	/** The document-symbol tree, or `null` when the text is not ECUC-Values. */
	textSymbols(uri: string, version: number): Promise<EngineTextSymbol[] | null>;
	/** The reference token or element at one UTF-16 offset. */
	textToken(uri: string, version: number, offset: number): Promise<EngineTextTokenAnswer>;
	/** Resolvable reference-token links for the cached document. */
	textLinks(uri: string, version: number): Promise<EngineTextLink[]>;
	/** The hover for one UTF-16 offset, or `null` when no token contains it. */
	textHover(uri: string, version: number, offset: number): Promise<EngineTextHover | null>;
	/** The whole diff document: row chunks assembled, headers and summary from the last frame. */
	computeDiff(
		left: EngineDiffSide,
		right: EngineDiffSide,
		options?: EngineDiffOptions
	): Promise<DiffDocument>;
	/** The rows one copy changed, or the reason a full rebuild is required. */
	patchDiff(
		left: EngineDiffSide,
		right: EngineDiffSide,
		edit: EngineDiffEdit
	): Promise<EngineDiffPatchResult>;
	/** The span one merge arrow writes, computed against the engine's documents. */
	planCopy?(request: EngineCopyRequest): Promise<EngineCopyPlan>;
	/** Occurrences in one document's row fields. */
	searchDocument?(docId: number, query: string, options: FindOptions): Promise<FindResult>;
	/** The validated plans for one or every replaceable match. */
	replaceDocument?(docId: number, request: ReplaceRequest): Promise<ReplaceResult>;
	/** Occurrences in the last diff's cells. */
	searchDiff?(
		left: EngineDiffSide,
		right: EngineDiffSide,
		query: string,
		options: FindOptions,
		changesOnly: boolean
	): Promise<DiffFindResult>;
	closeDocument(docId: number): Promise<void>;
	/** A side-effect-free probe used by diagnostics and tests. */
	engineVersion(): string;
	/** Current process state; present on the supervisor-backed engine. */
	health?(): Promise<EngineHealth>;
	/** Replaces the process on demand; open documents are replayed. */
	restart?(): Promise<void>;
	/**
	 * The in-memory quarantine for a document that crashed the engine, until `clearQuarantine`.
	 * Absent outside the supervisor.
	 */
	quarantineFor?(uri: string): EngineQuarantine | undefined;
	/** Lets a quarantined document be opened again, e.g. from the Reload action. */
	clearQuarantine?(uri: string): void;
	/** State transitions, so the host can keep the status bar current. */
	onDidChangeState?(listener: EngineStateListener): { dispose(): void };
	dispose(): void;
}

export type EngineEditRequest =
	| { kind: 'value'; nodeId: string; value: string }
	| { kind: 'field'; nodeId: string; field: 'shortName' | 'definitionRef'; value: string };

/** A protocol mismatch that must refuse activation, with both versions named. */
export function protocolDiagnostic(header: Record<string, unknown>): string | undefined {
	const protocol = header.protocol;
	if (protocol !== EXPECTED_PROTOCOL) {
		return `engine protocol ${String(protocol)} does not match ${EXPECTED_PROTOCOL}`;
	}
	return undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object';
}

/** The largest body sent in one frame; the header and room for the prefix stay below 64 MiB. */
const DATAGRAM_LIMIT = 56 * 1024 * 1024;
/** Chunk size for a document above `DATAGRAM_LIMIT`. */
const UPLOAD_CHUNK = 8 * 1024 * 1024;
/** Hard cap for one document, matching the engine's assembled-buffer limit. */
const MAX_DOCUMENT = 512 * 1024 * 1024;

function documentId(chunk: { header: Record<string, unknown> }): number {
	const docId = chunk.header.docId;
	if (typeof docId !== 'number' || !Number.isInteger(docId)) {
		throw new Error('engine did not return a document id');
	}
	return docId;
}

/** Uploads one large document in raw byte chunks and returns its process document id. */
async function openChunked(
	client: EngineClient,
	uri: string,
	options: EngineRowOptions,
	bytes: Buffer
): Promise<number> {
	const begin = await client.request('doc.open.begin', { uri, options });
	const uploadId = begin.header.uploadId;
	if (typeof uploadId !== 'number') {
		throw new Error('engine did not return an upload id');
	}
	try {
		for (let seq = 0, at = 0; at < bytes.length; seq++, at += UPLOAD_CHUNK) {
			await client.request(
				'doc.open.chunk',
				{ uploadId, seq },
				bytes.subarray(at, Math.min(at + UPLOAD_CHUNK, bytes.length))
			);
		}
		const opened = await client.request('doc.open.end', { uploadId }, undefined, 120_000);
		return documentId(opened);
	} catch (error) {
		void client.request('upload.abort', { uploadId }, undefined, 2_000).catch(() => undefined);
		throw error;
	}
}

/** Uploads one large workspace file in raw chunks and returns its projection. */
async function loadWorkspaceChunked(
	client: EngineClient,
	uri: string,
	bytes: Buffer,
	priority?: WorkPriority
): Promise<FileIndex> {
	const begin = await client.request('index.load.begin', { uri }, undefined, 30_000, priority);
	const uploadId = begin.header.uploadId;
	if (typeof uploadId !== 'number') {
		throw new Error('engine did not return an upload id');
	}
	try {
		for (let seq = 0, at = 0; at < bytes.length; seq++, at += UPLOAD_CHUNK) {
			await client.request(
				'index.load.chunk',
				{ uploadId, seq },
				bytes.subarray(at, Math.min(at + UPLOAD_CHUNK, bytes.length)),
				30_000,
				priority
			);
		}
		const loaded = await client.request('index.load.end', { uploadId }, undefined, 120_000, priority);
		return parseJson<FileIndex>(loaded);
	} catch (error) {
		void client.request('upload.abort', { uploadId }, undefined, 2_000).catch(() => undefined);
		throw error;
	}
}

function hasSides(envelope: Record<string, unknown>): boolean {
	return isObject(envelope.left) && isObject(envelope.right);
}

function hasCounters(envelope: Record<string, unknown>): boolean {
	return Array.isArray(envelope.labels) && isObject(envelope.summary);
}

/** The final frame's document envelope, checked before it is trusted. */
function isDiffEnvelope(value: unknown): value is Omit<DiffDocument, 'rows'> {
	return isObject(value) && hasSides(value) && hasCounters(value);
}

function parseJson<T>(chunk: { body: Buffer }): T {
	return JSON.parse(chunk.body.toString('utf8')) as T;
}

/** Parses a JSON answer that may be `null` (the engine's "not found"). */
function parseNullable<T>(chunk: { body: Buffer }): T | undefined {
	const value = parseJson<T | null>(chunk);
	return value === null ? undefined : value;
}

export function createEngine(client: EngineClient, version: string): CoreEngine {
	return {
		kind: 'rust',
		protocol: EXPECTED_PROTOCOL,
		openDocument: async (uri, readText, options) => {
			const bytes = Buffer.from(readText(), 'utf8');
			if (bytes.length > MAX_DOCUMENT) {
				throw new EngineError(
					`document is ${Math.round(bytes.length / (1024 * 1024))} MiB; the engine accepts at most ${MAX_DOCUMENT / (1024 * 1024)} MiB`,
					'too_large'
				);
			}
			if (bytes.length > DATAGRAM_LIMIT) {
				return openChunked(client, uri, options, bytes);
			}
			const opened = await client.request('doc.open', { uri, options }, bytes);
			return documentId(opened);
		},
		planEdit: async (docId, request) => {
			const planned = await client.request('doc.plan', { docId, ...request });
			return parseJson<EngineEditPlan>(planned);
		},
		updateDocument: async (docId, edits) => {
			const updated = await client.request('doc.update', { docId, edits });
			if (updated.body.length === 0) {
				return undefined;
			}
			return parseJson<EngineRowPatch>(updated);
		},
		documentRows: async (docId, options, onChunk) => {
			const parsed: EcucRow[][] = [];
			const chunks = await client.requestStream(
				'doc.rows',
				{ docId, options },
				undefined,
				60_000,
				onChunk === undefined
					? undefined
					: (chunk) => {
							const rows = parseJson<EcucRow[]>(chunk);
							parsed.push(rows);
							onChunk({
								rows,
								total: chunk.header.chunk?.total,
								last: chunk.header.chunk?.last === true
							});
						}
			);
			return chunks.flatMap((chunk, index) => parsed[index] ?? parseJson<EcucRow[]>(chunk));
		},
		indexProjection: async (docId, file) => {
			const projected = await client.request('doc.index', { docId, file });
			return parseJson<FileIndex>(projected);
		},
		loadWorkspace: async (uri, text, priority) => {
			if (Buffer.byteLength(text) > DATAGRAM_LIMIT) {
				return loadWorkspaceChunked(client, uri, Buffer.from(text, 'utf8'), priority);
			}
			const loaded = await client.request('index.load', { uri }, text, 60_000, priority);
			return parseJson<FileIndex>(loaded);
		},
		parseWorkspaceFile: async (uri, text) => {
			const parsed = await client.request('index.file', { uri }, text, 60_000);
			return parseJson<FileIndex>(parsed);
		},
		upsertWorkspace: async (files) => {
			for (const file of files) {
				await client.request('index.upsert', {}, JSON.stringify(file), 60_000);
			}
		},
		loadWorkspaceMany: async (files, reset, priority) => {
			if (files.length === 1 && Buffer.byteLength(files[0].text) > DATAGRAM_LIMIT) {
				if (reset) {
					await client.request('index.loadMany', { reset: true }, '[]', 60_000, priority);
				}
				const file = await loadWorkspaceChunked(
					client,
					files[0].uri,
					Buffer.from(files[0].text, 'utf8'),
					priority
				);
				return [file];
			}
			const loaded = await client.request(
				'index.loadMany',
				{ reset },
				JSON.stringify(files),
				120_000,
				priority
			);
			return parseJson<FileIndex[]>(loaded);
		},
		workspaceSnapshot: async () => {
			const snapshot = await client.request('index.snapshot', {}, undefined, 120_000);
			return parseJson<FileIndex[]>(snapshot);
		},
		removeWorkspace: async (uri) => {
			await client.request('index.remove', { uri });
		},
		workspaceStats: async () => parseJson<IndexStats>(await client.request('index.stats')),
		workspaceElement: async (path) =>
			parseNullable<IndexElement>(await client.request('index.element', { path })),
		resolveWorkspaceTarget: async (targetPath, targetDest, sourceFile) =>
			parseJson<ElementResolution>(
				await client.request('index.resolveTarget', {
					path: targetPath,
					dest: targetDest,
					sourceFile
				})
			),
		workspaceReferencesFor: async (target) =>
			parseJson<IndexReference[]>(
				await client.request('index.referencesFor', { element: target })
			),
		workspaceDefinition: async (definitionRef) =>
			parseNullable<DefinitionInfo>(
				await client.request('index.definition', { definitionRef })
			),
		workspaceDefinitionEntry: async (rawPath) =>
			parseNullable<IndexDefinition>(
				await client.request('index.definitionEntry', { definitionRef: rawPath })
			),
		workspaceDefinitionCandidateCount: async (rawPath) => {
			const answer = await client.request('index.definitionCandidateCount', {
				definitionRef: rawPath
			});
			return parseJson<number>(answer);
		},
		workspaceDefinitionUsers: async (definitionPath) =>
			parseJson<Array<IndexElement | IndexReference>>(
				await client.request('index.definitionUsers', { definitionPath })
			),
		openText: async (uri, version, text) =>
			parseJson<EngineTextDocument>(await client.request('text.open', { uri, version }, text)),
		closeText: async (uri) => {
			await client.request('text.close', { uri });
		},
		textSymbols: async (uri, version) => {
			const symbols = parseNullable<EngineTextSymbol[]>(
				await client.request('text.symbols', { uri, version })
			);
			return symbols ?? null;
		},
		textToken: async (uri, version, offset) =>
			parseJson<EngineTextTokenAnswer>(
				await client.request('text.token', { uri, version, offset })
			),
		textLinks: async (uri, version) =>
			parseJson<EngineTextLink[]>(await client.request('text.links', { uri, version })),
		textHover: async (uri, version, offset) => {
			const hover = parseNullable<EngineTextHover>(
				await client.request('text.hover', { uri, version, offset })
			);
			return hover ?? null;
		},
		computeDiff: async (left, right, options = {}) => {
			const chunks = await client.requestStream('diff.compute', { left, right, options }, undefined, 60_000);
			const envelope = chunks.map((chunk) => chunk.header.document).find((found) => found !== undefined);
			if (!isDiffEnvelope(envelope)) {
				throw new Error('engine returned no diff envelope');
			}
			const rows = chunks
				.filter((chunk) => chunk.body.length > 0)
				.flatMap((chunk) => parseJson<DiffDocument['rows']>(chunk));
			return { ...envelope, rows };
		},
		patchDiff: async (left, right, edit) => {
			const answer = await client.request('diff.patch', { left, right, edit }, undefined, 120_000);
			if (answer.header.patch === true) {
				const patch = JSON.parse(answer.body.toString('utf8')) as EngineDiffPatch;
				return { patch };
			}
			return { reason: typeof answer.header.reason === 'string' ? answer.header.reason : 'unknown' };
		},
		planCopy: async (request) => {
			const answer = await client.request('copy.plan', { ...request });
			return parseJson<EngineCopyPlan>(answer);
		},
		searchDocument: async (docId, query, options) => {
			const answer = await client.request('doc.search', { docId, query, options });
			return parseJson<FindResult>(answer);
		},
		replaceDocument: async (docId, request) => {
			const answer = await client.request('doc.replace', { docId, ...request });
			return parseJson<ReplaceResult>(answer);
		},
		searchDiff: async (left, right, query, options, changesOnly) => {
			const answer = await client.request('diff.search', { left, right, query, options, changesOnly });
			return parseJson<DiffFindResult>(answer);
		},
		closeDocument: async (docId) => {
			if (client.isClosed) {
				return;
			}
			await client.request('doc.close', { docId }, undefined, 2000);
		},
		engineVersion: () => version,
		dispose: () => client.dispose()
	};
}
