/**
 * The engine supervisor.
 *
 * `EngineClient` owns one process. This module owns the lifetime: when the process
 * exits or answers with a protocol error, the next request spawns a new one, reopens
 * every live document and keeps the host's document ids stable. The rest of the host
 * only sees `CoreEngine`.
 *
 * Pure: no `vscode` import. State changes are reported through listeners so the
 * status bar can follow the process without polling.
 */
import { readFile } from 'node:fs/promises';

import type { DiffDocument } from '../../core/diff/diffModel';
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
import {
	EngineError,
	EXPECTED_PROTOCOL,
	type EngineClient,
	type EngineSpawner,
	type WorkPriority
} from './engineClient';
import {
	createEngine,
	type CoreEngine,
	type EngineCopyPlan,
	type EngineCopyRequest,
	type EngineDiffEdit,
	type EngineDiffOptions,
	type EngineDiffPatchResult,
	type EngineDiffSide,
	type EngineEditPlan,
	type EngineEditRequest,
	type EngineQuarantine,
	type EngineRowChunk,
	type EngineRowOptions,
	type EngineRowPatch,
	type EngineTextChange,
	type EngineTextDocument,
	type EngineTextHover,
	type EngineTextLink,
	type EngineTextSource,
	type EngineTextSymbol,
	type EngineTextToken,
	type EngineTextTokenAnswer
} from './coreEngine';
import type {
	DiffFindResult,
	FindOptions,
	FindResult,
	ReplaceRequest,
	ReplaceResult
} from '../../core/searchModel';
import { engineProcessMachine } from './engineHealth';
import type {
	EngineHealth,
	EngineProcessState,
	EngineStateChange,
	EngineStateListener
} from './engineHealth';
import { validateHandshake } from './engineHandshake';
import { dispatch } from '../../core/stateMachine';

const DEFAULT_MAX_RESTARTS = 5;
const BASE_RESTART_DELAY_MS = 100;
const MAX_RESTART_DELAY_MS = 2_000;
const HANDSHAKE_TIMEOUT_MS = 10_000;

interface EngineSupervisorOptions {
	binary: string;
	root: string;
	start: EngineSpawner;
	/** Fail after this many consecutive unsuccessful spawns. */
	maxRestarts?: number;
}

interface LiveDocument {
	/** The id the host holds; never changes. */
	id: number;
	uri: string;
	/** Reads the host's current text, so a replay reopens what the user sees. */
	readText: EngineTextSource;
	options: EngineRowOptions;
	/** The current process's id; replaced after a replay. */
	processId?: number;
}

const PROCESS_FAILURES = new Set(['exited', 'protocol', 'fatal', 'disposed']);

function isProcessFailure(error: unknown): boolean {
	return error instanceof EngineError && error.code !== undefined && PROCESS_FAILURES.has(error.code);
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		timer.unref?.();
	});
}

function warmRestartDelay(failures: number): number {
	return Math.min(BASE_RESTART_DELAY_MS * 2 ** Math.max(0, failures - 1), MAX_RESTART_DELAY_MS);
}

export class EngineSupervisor implements CoreEngine {
	public readonly kind = 'rust' as const;
	public readonly protocol = EXPECTED_PROTOCOL;

	private readonly binary: string;
	private readonly root: string;
	private readonly spawn: EngineSpawner;
	private readonly maxRestarts: number;
	private readonly listeners = new Set<EngineStateListener>();
	private readonly documents = new Map<number, LiveDocument>();
	private readonly quarantined = new Map<string, EngineQuarantine>();

	private client: EngineClient | undefined;
	private engine: CoreEngine | undefined;
	/** The document whose request is running, used to attribute a process exit. */
	private activeUri: string | undefined;
	/** The document the failed request belonged to, captured before cleanup. */
	private failedUri: string | undefined;
	private connecting: Promise<CoreEngine> | undefined;
	private warmTimer: NodeJS.Timeout | undefined;
	private nextDocumentId = 1;
	private spawns = 0;
	private failures = 0;
	private failedProcess = false;
	private restarts = 0;
	private version = '';
	private startedAt = 0;
	private state: EngineProcessState = 'starting';
	private lastError: string | undefined;
	private lastErrorCode: string | undefined;
	private disposed = false;

	public constructor(options: EngineSupervisorOptions) {
		this.binary = options.binary;
		this.root = options.root;
		this.spawn = options.start;
		this.maxRestarts = options.maxRestarts ?? DEFAULT_MAX_RESTARTS;
	}

	/** Starts the first process and completes the handshake. */
	public async start(): Promise<void> {
		await this.ensureEngine();
	}

	public onDidChangeState(listener: EngineStateListener): { dispose(): void } {
		this.listeners.add(listener);
		return { dispose: () => this.listeners.delete(listener) };
	}

	public quarantineFor(uri: string): EngineQuarantine | undefined {
		return this.quarantined.get(uri);
	}

	public clearQuarantine(uri: string): void {
		this.quarantined.delete(uri);
	}

	public async health(): Promise<EngineHealth> {
		return { ...this.healthSnapshot(), memoryBytes: await this.engineMemory() };
	}

	private healthSnapshot(): EngineHealth {
		return {
			state: this.state,
			version: this.versionOrUndefined(),
			protocol: EXPECTED_PROTOCOL,
			pid: this.client?.pid,
			uptimeMs: this.uptime(),
			restarts: this.restarts,
			openDocuments: this.documents.size,
			pendingRequests: this.pendingRequests(),
			lastError: this.lastError
		};
	}

	private versionOrUndefined(): string | undefined {
		return this.version === '' ? undefined : this.version;
	}

	private pendingRequests(): number {
		return this.client?.pendingCount ?? 0;
	}

	private uptime(): number {
		return this.startedAt === 0 ? 0 : Date.now() - this.startedAt;
	}

	public async restart(): Promise<void> {
		if (this.disposed) {
			throw new EngineError('engine is disposed', 'disposed');
		}
		const previous = this.client;
		this.client = undefined;
		this.engine = undefined;
		previous?.dispose();
		this.failures = 0;
		this.failedProcess = false;
		this.setState('restarting');
		await this.ensureEngine();
	}

	public async openDocument(uri: string, readText: EngineTextSource, options: EngineRowOptions): Promise<number> {
		const previous = this.activeUri;
		this.activeUri = uri;
		try {
			return await this.withEngine(async (engine) => {
				const processId = await engine.openDocument(uri, readText, options);
				const id = this.nextDocumentId++;
				this.documents.set(id, { id, uri, readText, options, processId });
				// An explicit reopen is the retry; a stale entry must not outlive it.
				this.quarantined.delete(uri);
				return id;
			});
		} catch (error) {
			if (isProcessFailure(error)) {
				this.failedUri = uri;
			}
			throw error;
		} finally {
			this.activeUri = previous;
		}
	}

	public async planEdit(docId: number, request: EngineEditRequest): Promise<EngineEditPlan> {
		return this.withDocument(docId, (_document, engine, processId) => engine.planEdit(processId, request));
	}

	public async updateDocument(
		docId: number,
		edits: readonly EngineTextChange[]
	): Promise<EngineRowPatch | undefined> {
		return this.withDocument(docId, (_live, engine, processId) => engine.updateDocument(processId, edits));
	}

	public async documentRows(
		docId: number,
		options: EngineRowOptions,
		onChunk?: (chunk: EngineRowChunk) => void
	): Promise<EcucRow[]> {
		return this.withDocument(docId, (_live, engine, processId) =>
			engine.documentRows(processId, options, onChunk)
		);
	}

	public async computeDiff(
		left: EngineDiffSide,
		right: EngineDiffSide,
		options?: EngineDiffOptions
	): Promise<DiffDocument> {
		return this.withEngine(async (engine) => {
			const [leftSide, rightSide] = await Promise.all([
				this.translateSide(engine, left),
				this.translateSide(engine, right)
			]);
			return engine.computeDiff(leftSide, rightSide, options);
		});
	}

	public async patchDiff(
		left: EngineDiffSide,
		right: EngineDiffSide,
		edit: EngineDiffEdit
	): Promise<EngineDiffPatchResult> {
		return this.withEngine(async (engine) => {
			const [leftSide, rightSide] = await Promise.all([
				this.translateSide(engine, left),
				this.translateSide(engine, right)
			]);
			return engine.patchDiff(leftSide, rightSide, edit);
		});
	}

	public async planCopy(request: EngineCopyRequest): Promise<EngineCopyPlan> {
		return this.withEngine(async (engine) => {
			if (engine.planCopy === undefined) {
				throw new EngineError('the engine does not plan copies', 'unsupported');
			}
			const targetDocId = await this.translateDocumentId(engine, request.targetDocId);
			const translated: EngineCopyRequest = {
				...request,
				targetDocId,
				...(request.sourceDocId === undefined
					? {}
					: { sourceDocId: await this.translateDocumentId(engine, request.sourceDocId) })
			};
			return engine.planCopy(translated);
		});
	}

	public async projectionFor(uri: string): Promise<FileIndex | undefined> {
		for (const [docId, document] of this.documents) {
			if (document.uri !== uri) {
				continue;
			}
			try {
				return await this.withDocument(docId, (_live, engine, processId) => {
					if (engine.indexProjection === undefined) {
						throw new EngineError('the engine has no index projection', 'unsupported');
					}
					return engine.indexProjection(processId, uri);
				});
			} catch {
				return undefined;
			}
		}
		return undefined;
	}

	public async loadWorkspace(uri: string, text: string, priority?: WorkPriority): Promise<FileIndex> {
		return this.withEngine((engine) => engine.loadWorkspace(uri, text, priority));
	}

	public async parseWorkspaceFile(uri: string, text: string): Promise<FileIndex> {
		return this.withEngine((engine) => engine.parseWorkspaceFile(uri, text));
	}

	public async loadWorkspaceMany(
		files: readonly { uri: string; text: string }[],
		reset: boolean,
		priority?: WorkPriority
	): Promise<FileIndex[]> {
		return this.withEngine((engine) => engine.loadWorkspaceMany(files, reset, priority));
	}

	public async workspaceSnapshot(): Promise<FileIndex[]> {
		return this.withEngine((engine) => engine.workspaceSnapshot());
	}

	public async removeWorkspace(uri: string): Promise<void> {
		return this.withEngine((engine) => engine.removeWorkspace(uri));
	}

	public async workspaceStats(): Promise<IndexStats> {
		return this.withEngine((engine) => engine.workspaceStats());
	}

	public async workspaceElement(path: string): Promise<IndexElement | undefined> {
		return this.withEngine((engine) => engine.workspaceElement(path));
	}

	public async resolveWorkspaceTarget(
		targetPath: string,
		targetDest?: string,
		sourceFile?: string
	): Promise<ElementResolution> {
		return this.withEngine((engine) =>
			engine.resolveWorkspaceTarget(targetPath, targetDest, sourceFile)
		);
	}

	public async workspaceReferencesFor(target: IndexElement): Promise<IndexReference[]> {
		return this.withEngine((engine) => engine.workspaceReferencesFor(target));
	}

	public async workspaceDefinition(definitionRef: string): Promise<DefinitionInfo | undefined> {
		return this.withEngine((engine) => engine.workspaceDefinition(definitionRef));
	}

	public async workspaceDefinitionEntry(rawPath: string): Promise<IndexDefinition | undefined> {
		return this.withEngine((engine) => engine.workspaceDefinitionEntry(rawPath));
	}

	public async workspaceDefinitionCandidateCount(rawPath: string): Promise<number> {
		return this.withEngine((engine) => engine.workspaceDefinitionCandidateCount(rawPath));
	}

	public async workspaceDefinitionUsers(
		definitionPath: string
	): Promise<Array<IndexElement | IndexReference>> {
		return this.withEngine((engine) => engine.workspaceDefinitionUsers(definitionPath));
	}

	public async openText(uri: string, version: number, text: string): Promise<EngineTextDocument> {
		return this.withEngine((engine) => engine.openText(uri, version, text));
	}

	public async closeText(uri: string): Promise<void> {
		return this.withEngine((engine) => engine.closeText(uri));
	}

	public async textSymbols(uri: string, version: number): Promise<EngineTextSymbol[] | null> {
		return this.withEngine((engine) => engine.textSymbols(uri, version));
	}

	public async textToken(
		uri: string,
		version: number,
		offset: number
	): Promise<EngineTextTokenAnswer> {
		return this.withEngine((engine) => engine.textToken(uri, version, offset));
	}

	public async textLinks(uri: string, version: number): Promise<EngineTextLink[]> {
		return this.withEngine((engine) => engine.textLinks(uri, version));
	}

	public async textHover(
		uri: string,
		version: number,
		offset: number
	): Promise<EngineTextHover | null> {
		return this.withEngine((engine) => engine.textHover(uri, version, offset));
	}

	public async searchDocument(docId: number, query: string, options: FindOptions): Promise<FindResult> {		return this.withDocument(docId, (_document, engine, processId) => {
			if (engine.searchDocument === undefined) {
				throw new EngineError('the engine does not search documents', 'unsupported');
			}
			return engine.searchDocument(processId, query, options);
		});
	}

	public async replaceDocument(docId: number, request: ReplaceRequest): Promise<ReplaceResult> {
		return this.withDocument(docId, (_document, engine, processId) => {
			if (engine.replaceDocument === undefined) {
				throw new EngineError('the engine does not replace document text', 'unsupported');
			}
			return engine.replaceDocument(processId, request);
		});
	}

	public async searchDiff(
		left: EngineDiffSide,
		right: EngineDiffSide,
		query: string,
		options: FindOptions,
		changesOnly: boolean
	): Promise<DiffFindResult> {
		return this.withEngine(async (engine) => {
			if (engine.searchDiff === undefined) {
				throw new EngineError('the engine does not search diffs', 'unsupported');
			}
			const [leftSide, rightSide] = await Promise.all([
				this.translateSide(engine, left),
				this.translateSide(engine, right)
			]);
			return engine.searchDiff(leftSide, rightSide, query, options, changesOnly);
		});
	}

	public async closeDocument(docId: number): Promise<void> {
		const document = this.documents.get(docId);
		if (document === undefined) {
			return;
		}
		this.documents.delete(docId);
		await this.closeInProcess(document);
	}

	private async closeInProcess(document: LiveDocument): Promise<void> {
		const target = this.closableProcess(document);
		if (target === undefined) {
			return;
		}
		try {
			await target.engine.closeDocument(target.processId);
		} catch {
			// A dead process already forgot the document; the restart will not replay it.
		}
	}

	private closableProcess(
		document: LiveDocument
	): { engine: CoreEngine; processId: number } | undefined {
		const processId = document.processId;
		const engine = this.engine;
		if (processId === undefined || engine === undefined || !this.hasLiveProcess()) {
			return undefined;
		}
		return { engine, processId };
	}

	public engineVersion(): string {
		return this.version || 'unknown';
	}

	public dispose(): void {
		if (this.disposed) {
			return;
		}
		this.disposed = true;
		if (this.warmTimer !== undefined) {
			clearTimeout(this.warmTimer);
			this.warmTimer = undefined;
		}
		this.documents.clear();
		this.setState('disposed');
		this.listeners.clear();
		this.client?.dispose();
		this.client = undefined;
		this.engine = undefined;
	}

	// -----------------------------------------------------------------------
	// Process lifetime
	// -----------------------------------------------------------------------

	private ensureEngine(): Promise<CoreEngine> {
		if (this.disposed) {
			return Promise.reject(new EngineError('engine supervisor is disposed', 'disposed'));
		}
		if (this.hasLiveProcess()) {
			return Promise.resolve(this.engine as CoreEngine);
		}
		if (this.state === 'failed') {
			return Promise.reject(this.unavailableError());
		}
		return this.connectOnce();
	}

	private hasLiveProcess(): boolean {
		return this.engine !== undefined && this.client !== undefined && !this.client.isClosed;
	}

	private connectOnce(): Promise<CoreEngine> {
		if (this.connecting === undefined) {
			this.connecting = this.replaceProcess().finally(() => {
				this.connecting = undefined;
			});
		}
		return this.connecting;
	}

	private async replaceProcess(): Promise<CoreEngine> {
		await this.waitBeforeRestart();
		this.noteSpawnAttempt();
		let client: EngineClient | undefined;
		try {
			client = await this.spawn(this.binary, this.root, (error) => this.handleClientExit(error));
			const opened = await this.openProcess(client);
			this.installProcess(client, opened.engine, opened.version);
			return opened.engine;
		} catch (error) {
			client?.dispose();
			if (this.disposed) {
				throw new EngineError('engine supervisor is disposed', 'disposed');
			}
			throw this.noteFailure(error);
		}
	}

	private async waitBeforeRestart(): Promise<void> {
		if (this.failures === 0) {
			return;
		}
		await delay(Math.min(BASE_RESTART_DELAY_MS * 2 ** (this.failures - 1), MAX_RESTART_DELAY_MS));
	}

	private noteSpawnAttempt(): void {
		this.setState(this.spawns === 0 ? 'starting' : 'restarting');
		this.spawns += 1;
		this.restarts = this.spawns - 1;
	}

	private async openProcess(
		client: EngineClient
	): Promise<{ engine: CoreEngine; version: string }> {
		const hello = await client.request('hello', {}, undefined, HANDSHAKE_TIMEOUT_MS);
		const validated = validateHandshake(hello.header as Record<string, unknown>);
		if ('diagnostic' in validated) {
			throw new EngineError(validated.diagnostic, 'protocol');
		}
		const version = validated.version;
		const engine = createEngine(client, version);
		// Documents are replayed lazily: the next request for one opens it in this process.
		return { engine, version };
	}

	private installProcess(client: EngineClient, engine: CoreEngine, version: string): void {
		if (this.disposed) {
			client.dispose();
			throw new EngineError('engine supervisor is disposed', 'disposed');
		}
		this.client?.dispose();
		this.client = client;
		this.engine = engine;
		this.version = version;
		for (const document of this.documents.values()) {
			document.processId = undefined;
		}
		this.startedAt = Date.now();
		this.failedProcess = false;
		// A new process has no crashed document; a failure attributed before the
		// restart must not quarantine an unrelated file on a later idle exit.
		this.failedUri = undefined;
		this.setState('running');
	}

	private noteFailure(error: unknown): Error {
		this.failures += 1;
		this.lastError = error instanceof Error ? error.message : String(error);
		this.engine = undefined;
		this.client = undefined;
		if (this.failures >= this.maxRestarts) {
			this.setState('failed', this.lastError);
			return this.unavailableError();
		}
		this.setState('restarting', this.lastError);
		this.scheduleWarmRestart();
		return error instanceof Error ? error : new Error(this.lastError);
	}

	private unavailableError(): EngineError {
		const reason = this.lastError === undefined ? 'no engine process' : this.lastError;
		return new EngineError(
			`The Rust engine is unavailable after ${this.failures} attempts: ${reason}. ` +
				'Run "ARXML Scope: Show Engine Status" for details, then run "ARXML Scope: Restart Engine", click Reload, or reinstall the extension.',
			'unavailable'
		);
	}

	private scheduleWarmRestart(): void {
		if (!this.canScheduleWarmRestart()) {
			return;
		}
		this.warmTimer = setTimeout(() => this.warmRestart(), warmRestartDelay(this.failures));
		this.warmTimer.unref?.();
	}

	private canScheduleWarmRestart(): boolean {
		return !this.disposed && this.warmTimer === undefined && this.connecting === undefined;
	}

	private warmRestart(): void {
		this.warmTimer = undefined;
		if (this.disposed) {
			return;
		}
		void this.ensureEngine().catch(() => {
			// noteFailure scheduled the next attempt; stop at the limit.
		});
	}

	// -----------------------------------------------------------------------
	// Requests and documents
	// -----------------------------------------------------------------------

	private async withEngine<T>(run: (engine: CoreEngine) => Promise<T>): Promise<T> {
		const engine = await this.ensureEngine();
		try {
			const value = await run(engine);
			this.failures = 0;
			this.lastError = undefined;
			this.lastErrorCode = undefined;
			return value;
		} catch (error) {
			if (isProcessFailure(error)) {
				this.noteProcessFailure(error);
			}
			throw error;
		}
	}

	private async withDocument<T>(
		docId: number,
		run: (document: LiveDocument, engine: CoreEngine, processId: number) => Promise<T>
	): Promise<T> {
		const document = this.requireDocument(docId);
		return this.withEngine(async (engine) => {
			const processId = await this.openInProcess(engine, document);
			const previous = this.activeUri;
			this.activeUri = document.uri;
			try {
				return await run(document, engine, processId);
			} catch (error) {
				if (isProcessFailure(error)) {
					this.failedUri = document.uri;
				}
				throw error;
			} finally {
				this.activeUri = previous;
			}
		});
	}

	private requireDocument(docId: number): LiveDocument {
		const document = this.documents.get(docId);
		if (document === undefined) {
			throw new EngineError(`unknown document ${docId}`, 'doc');
		}
		return document;
	}

	/** Replays or opens the document on first use after a process change. */
	private async openInProcess(engine: CoreEngine, document: LiveDocument): Promise<number> {
		if (document.processId !== undefined) {
			return document.processId;
		}
		const previous = this.activeUri;
		this.activeUri = document.uri;
		try {
			document.processId = await engine.openDocument(document.uri, document.readText, document.options);
			return document.processId;
		} catch (error) {
			if (isProcessFailure(error)) {
				this.failedUri = document.uri;
			}
			throw error;
		} finally {
			this.activeUri = previous;
		}
	}

	private async translateSide(engine: CoreEngine, side: EngineDiffSide): Promise<EngineDiffSide> {
		const document = this.requireDocument(side.docId);
		return { ...side, docId: await this.openInProcess(engine, document) };
	}

	private async translateDocumentId(engine: CoreEngine, docId: number): Promise<number> {
		const document = this.requireDocument(docId);
		return this.openInProcess(engine, document);
	}

	/** The crashed document is quarantined and every other document loses its process id. */
	private parkCrashedDocument(crashedUri: string, reason: string): void {
		this.quarantined.set(crashedUri, { uri: crashedUri, reason });
		for (const [id, document] of this.documents) {
			if (document.uri === crashedUri) {
				this.documents.delete(id);
				continue;
			}
			document.processId = undefined;
		}
	}

	private failureMessage(error: unknown): string {
		return error instanceof Error ? error.message : String(error);
	}

	private crashedDocumentUri(): string | undefined {
		return this.failedUri ?? this.activeUri;
	}

	private crashReason(): string {
		return this.lastError ?? 'the engine process exited';
	}

	private noteProcessFailure(error: unknown): void {
		if (this.failedProcess) {
			return;
		}
		this.failedProcess = true;
		this.failures += 1;
		this.lastError = this.failureMessage(error);
		this.lastErrorCode = error instanceof EngineError ? error.code : undefined;
		this.engine = undefined;
		this.client = undefined;
		const crashedUri = this.quarantineCandidate();
		if (crashedUri !== undefined) {
			this.parkCrashedDocument(crashedUri, this.crashReason());
		}
		this.afterProcessFailure();
	}

	/**
	 * The document to quarantine, if any. A protocol/transport failure is an
	 * engine bug, not a bad document, so it restarts without quarantining.
	 */
	private quarantineCandidate(): string | undefined {
		const crashedUri = this.crashedDocumentUri();
		this.failedUri = undefined;
		return this.lastErrorCode === 'protocol' ? undefined : crashedUri;
	}

	private afterProcessFailure(): void {
		if (this.disposed) {
			return;
		}
		if (this.failures >= this.maxRestarts) {
			this.setState('failed', this.lastError);
			return;
		}
		this.setState('restarting', this.lastError);
		this.scheduleWarmRestart();
	}

	/** The process ended without a request waiting on it. */
	private handleClientExit(error: EngineError): void {
		if (this.disposed || this.state === 'failed') {
			return;
		}
		this.noteProcessFailure(error);
	}

	private async engineMemory(): Promise<number | undefined> {
		const client = this.client;
		const reported = await this.reportedMemory(client);
		if (reported !== undefined) {
			return reported;
		}
		const pid = client?.pid;
		return pid === undefined ? undefined : readResidentBytes(pid);
	}

	/** The engine's own resident bytes, when the status request answers in time. */
	private async reportedMemory(client: EngineClient | undefined): Promise<number | undefined> {
		if (client === undefined) {
			return undefined;
		}
		if (this.state !== 'running') {
			return undefined;
		}
		try {
			const reply = await client.request('status', {}, undefined, 1000);
			return positiveBytes(reply.header.memoryBytes);
		} catch {
			// The engine may be exiting; fall back to the pid below.
			return undefined;
		}
	}

	private setState(state: EngineProcessState, error?: string): void {
		const next = dispatch(engineProcessMachine, this.state, state);
		if (!next.ok) {
			// A transition the table does not declare is refused, not applied.
			return;
		}
		const changed = this.state !== state || error !== undefined;
		this.state = state;
		if (changed) {
			this.notify(error === undefined ? { state } : { state, error });
		}
	}

	private notify(change: EngineStateChange): void {
		for (const listener of [...this.listeners]) {
			try {
				listener(change);
			} catch {
				// A status listener must never break the engine path.
			}
		}
	}
}

/** A positive finite byte count, or nothing. */
function positiveBytes(value: unknown): number | undefined {
	if (typeof value !== 'number') {
		return undefined;
	}
	if (!Number.isFinite(value) || value <= 0) {
		return undefined;
	}
	return value;
}

/** Resident set size from `/proc`, on the platform where it is cheap to read. */
async function readResidentBytes(pid: number): Promise<number | undefined> {
	if (process.platform !== 'linux') {
		return undefined;
	}
	try {
		const status = await readFile(`/proc/${pid}/status`, 'utf8');
		const match = /VmRSS:\s+(\d+)\s+kB/.exec(status);
		return match === null ? undefined : Number(match[1]) * 1024;
	} catch {
		return undefined;
	}
}

/** Starts the supervisor and one engine process. */
export async function createEngineSupervisor(options: EngineSupervisorOptions): Promise<CoreEngine> {
	const supervisor = new EngineSupervisor(options);
	try {
		await supervisor.start();
		// A facade with own methods: host test doubles spread a CoreEngine, and a class
		// instance's prototype methods would not survive `{ ...engine }`.
		return {
			kind: supervisor.kind,
			protocol: supervisor.protocol,
			openDocument: (uri, text, rowOptions) => supervisor.openDocument(uri, text, rowOptions),
			planEdit: (docId, request) => supervisor.planEdit(docId, request),
			updateDocument: (docId, edits) => supervisor.updateDocument(docId, edits),
			documentRows: (docId, options, onChunk) => supervisor.documentRows(docId, options, onChunk),
			computeDiff: (left, right, diffOptions) => supervisor.computeDiff(left, right, diffOptions),
			patchDiff: (left, right, edit) => supervisor.patchDiff(left, right, edit),
			planCopy: (request) => supervisor.planCopy(request),
			projectionFor: (uri) => supervisor.projectionFor(uri),
			loadWorkspace: (uri, text, priority) => supervisor.loadWorkspace(uri, text, priority),
			parseWorkspaceFile: (uri, text) => supervisor.parseWorkspaceFile(uri, text),
			loadWorkspaceMany: (files, reset, priority) =>
				supervisor.loadWorkspaceMany(files, reset, priority),
			workspaceSnapshot: () => supervisor.workspaceSnapshot(),
			removeWorkspace: (uri) => supervisor.removeWorkspace(uri),
			workspaceStats: () => supervisor.workspaceStats(),
			workspaceElement: (path) => supervisor.workspaceElement(path),
			resolveWorkspaceTarget: (targetPath, targetDest, sourceFile) =>
				supervisor.resolveWorkspaceTarget(targetPath, targetDest, sourceFile),
			workspaceReferencesFor: (target) => supervisor.workspaceReferencesFor(target),
			workspaceDefinition: (definitionRef) => supervisor.workspaceDefinition(definitionRef),
			workspaceDefinitionEntry: (rawPath) => supervisor.workspaceDefinitionEntry(rawPath),
			workspaceDefinitionCandidateCount: (rawPath) =>
				supervisor.workspaceDefinitionCandidateCount(rawPath),
			workspaceDefinitionUsers: (definitionPath) =>
				supervisor.workspaceDefinitionUsers(definitionPath),
			openText: (uri, version, text) => supervisor.openText(uri, version, text),
			closeText: (uri) => supervisor.closeText(uri),
			textSymbols: (uri, version) => supervisor.textSymbols(uri, version),
			textToken: (uri, version, offset) => supervisor.textToken(uri, version, offset),
			textLinks: (uri, version) => supervisor.textLinks(uri, version),
			textHover: (uri, version, offset) => supervisor.textHover(uri, version, offset),
			searchDocument: (docId, query, options) => supervisor.searchDocument(docId, query, options),
			replaceDocument: (docId, request) => supervisor.replaceDocument(docId, request),
			searchDiff: (left, right, query, options, changesOnly) =>
				supervisor.searchDiff(left, right, query, options, changesOnly),
			closeDocument: (docId) => supervisor.closeDocument(docId),
			engineVersion: () => supervisor.engineVersion(),
			health: () => supervisor.health(),
			restart: () => supervisor.restart(),
			quarantineFor: (uri) => supervisor.quarantineFor(uri),
			clearQuarantine: (uri) => supervisor.clearQuarantine(uri),
			onDidChangeState: (listener) => supervisor.onDidChangeState(listener),
			dispose: () => supervisor.dispose()
		};
	} catch (error) {
		supervisor.dispose();
		throw error;
	}
}
