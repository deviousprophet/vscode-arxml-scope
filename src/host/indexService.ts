/**
 * Owns the workspace index lifecycle: discovery, streamed reads, the file
 * watcher, the status bar item and the rebuild command behind it.
 *
 * The engine owns parsing, workspace state and every lookup. This service only
 * feeds it text, tracks which files were handed over, and mirrors the engine's
 * answers. Nothing is written to disk; the engine is rebuilt from the workspace
 * on activation.
 */
import {
	closeSync,
	createReadStream,
	mkdirSync,
	openSync,
	promises as fs,
	renameSync,
	writeSync
} from 'fs';
import { createHash } from 'crypto';
import * as path from 'path';
import * as readline from 'readline';
import * as vscode from 'vscode';
import { compileExcludes } from '../core/index/glob';
import { RebuildGuard } from '../core/index/rebuildGuard';
import { detectEncoding } from '../core/text/encoding';
import type {
	DefinitionInfo,
	FileIndex,
	IndexDefinition,
	IndexElement,
	IndexReference,
	IndexStats
} from '../core/index/indexModel';
import type { ElementResolution, IndexSubscription } from '../core/index/workspaceView';
import { EngineWorkspace, type WorkspaceEngine } from './engine/engineWorkspace';
import type { DefinitionSource } from './ecucCustomEditorProvider';

const DEBOUNCE_MS = 250;
/** How long a save may claim its index projection is unchanged; the watcher fire is ~250 ms. */
const STABLE_SAVE_MS = 2000;
/** Text budget for one background workspace read/load window. */
export const WINDOW_BYTES = 32 * 1024 * 1024;
/** One engine load frame stays under 4 MiB so demand can preempt between batches. */
const BATCH_BYTES = 4 * 1024 * 1024;
/** Related files tracked for the open/saved file before falling back to its directory. */
export const DEMAND_MAX_FILES = 200;
const CACHE_VERSION = 1;
const RESTORE_BATCH_FILES = 32;

/** Cheap file identity; `hash` is reserved for explicit verification sets. */
export interface FileStamp {
	mtimeMs: number;
	size: number;
	hash?: string;
}

/** Sentinel stamp for open buffers: never matches a disk stat, never persisted. */
const OPEN_BUFFER_STAMP: FileStamp = { mtimeMs: 0, size: -1 };

/** One indexed file's metadata, mirrored from the engine's `FileIndex` answer. */
interface IndexedFile {
	lineStarts: readonly number[];
	elements: number;
	references: number;
	definitions: number;
	packages: readonly string[];
	/** Full projection kept for stamp reuse and the persisted cache. */
	file: FileIndex;
	stamp: FileStamp;
	/** Restored from the persisted cache and not yet stamp-verified. */
	restored: boolean;
}

export interface IndexServiceOptions {
	/** Extension storage root; cache lives under `workspace-index/<setHash>.jsonl`. */
	cacheDir?: string;
	/** Override the workspace-folder-set key (tests). */
	cacheKey?: string;
	cacheDebounceMs?: number;
	/** Text budget per window; defaults to `WINDOW_BYTES`. */
	windowBytes?: number;
	/** Optional boot-log sink; one line is written per demand reorder. */
	log?: (line: string) => void;
}

/** Build progress payload with the demand class visible to status/reporting. */
export interface IndexProgress {
	priority: 'demand' | 'background';
	demandPending: number;
	demandFiles: number;
}

interface CachedRecord {
	version: number;
	uri: string;
	stamp: FileStamp;
	file: FileIndex;
}

function sameStamp(left: FileStamp, right: FileStamp): boolean {
	return left.mtimeMs === right.mtimeMs && left.size === right.size;
}

function sameStringSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
	if (left.size !== right.size) {return false;}
	for (const item of left) {
		if (!right.has(item)) {return false;}
	}
	return true;
}

function workspaceSetKey(): string {
	const folders = (vscode.workspace.workspaceFolders ?? [])
		.map((folder) => folder.uri.toString())
		.sort();
	return createHash('sha1').update(folders.join('\n')).digest('hex').slice(0, 16);
}

interface IndexSettings {
	enabled: boolean;
	exclude: readonly string[];
	maxBytes: number;
}

function readExcludes(config: vscode.WorkspaceConfiguration): string[] {
	const raw = config.get<unknown>('exclude', []);
	if (Array.isArray(raw)) {
		return raw.filter((entry): entry is string => typeof entry === 'string');
	}
	return typeof raw === 'string' ? [raw] : [];
}

function readMaxMegabytes(config: vscode.WorkspaceConfiguration): number {
	const raw = config.get<unknown>('maxFileSizeMB', 50);
	if (typeof raw !== 'number' || !Number.isFinite(raw)) {
		return 50;
	}
	return Math.max(1, raw);
}

export function indexSettings(): IndexSettings {
	const config = vscode.workspace.getConfiguration('arxmlScope.index');
	const maxBytes = readMaxMegabytes(config) * 1024 * 1024;
	return {
		enabled: config.get<unknown>('enabled', true) === true,
		exclude: readExcludes(config),
		maxBytes
	};
}

export function isIndexableUri(uri: vscode.Uri): boolean {
	if (vscode.workspace.getWorkspaceFolder(uri) === undefined) {
		return false;
	}
	if (uri.scheme !== 'file') {
		return false;
	}
	const relative = vscode.workspace.asRelativePath(uri, false).replace(/\\/g, '/');
	return !compileExcludes(indexSettings().exclude)(relative);
}

function indexesFile(uri: vscode.Uri, settings: IndexSettings): boolean {
	if (!settings.enabled) {
		return false;
	}
	return isIndexableUri(uri);
}

function isExcludedUri(uri: vscode.Uri, exclude: (relative: string) => boolean): boolean {
	if (vscode.workspace.getWorkspaceFolder(uri) === undefined) {
		return true;
	}
	const relative = vscode.workspace.asRelativePath(uri, false).replace(/\\/g, '/');
	return exclude(relative);
}

function fileCountText(count: number): string {
	return `${count} file${count === 1 ? '' : 's'}`;
}

export function crossFileRulesSetting(): 'auto' | 'always' | 'never' {
	const value = vscode.workspace.getConfiguration('arxmlScope.validation').get<string>('crossFileRules', 'auto');
	return value === 'always' || value === 'never' ? value : 'auto';
}

function statusBarText(stats: IndexStats, building: boolean, modeLabel?: string): string {
	if (building) {
		return '$(sync~spin) ARXML Scope: indexing…';
	}
	const suffix = modeLabel === undefined ? '' : ` (${modeLabel})`;
	return `$(database) ARXML Scope: ${fileCountText(stats.files)} indexed${suffix}`;
}

type IndexSkipReason = 'too-large' | 'unsupported-encoding' | 'unreadable';

class IndexSkipError extends Error {
	constructor(readonly reason: Exclude<IndexSkipReason, 'unreadable'>) {
		super(reason);
		this.name = 'IndexSkipError';
	}
}

function skipReasonOf(error: unknown): IndexSkipReason {
	return error instanceof IndexSkipError ? error.reason : 'unreadable';
}

/** Starts the decoder once the head has enough bytes to identify the encoding. */
function startDecoder(decoding: FileDecoding, parts: string[]): void {
	const detected = detectEncoding(decoding.head);
	if (detected === undefined) {
		throw new IndexSkipError('unsupported-encoding');
	}
	decoding.decoder = new TextDecoder(detected.label);
	parts.push(decoding.decoder.decode(decoding.head.subarray(detected.bomBytes), { stream: true }));
	decoding.head = Buffer.alloc(0);
}

function finishDecoding(decoding: FileDecoding, parts: string[]): string {
	if (decoding.decoder === undefined) {
		throw new IndexSkipError('unsupported-encoding');
	}
	parts.push(decoding.decoder.decode());
	return parts.join('');
}

function consumeChunk(decoding: FileDecoding, chunk: Buffer, parts: string[]): void {
	if (decoding.decoder === undefined) {
		decoding.head = Buffer.concat([decoding.head, chunk]);
		if (decoding.head.length < 3) {
			return;
		}
		startDecoder(decoding, parts);
		return;
	}
	parts.push(decoding.decoder.decode(chunk, { stream: true }));
}

/** Reads one ARXML file as text for the engine to parse and index. */
async function readSourceText(uri: vscode.Uri, maxBytes: number): Promise<string> {
	const stat = await fs.stat(uri.fsPath);
	if (stat.size > maxBytes) {
		throw new IndexSkipError('too-large');
	}
	if (stat.size === 0) {
		return '';
	}
	const decoding: FileDecoding = { head: Buffer.alloc(0) };
	const parts: string[] = [];
	for await (const chunk of createReadStream(uri.fsPath, { highWaterMark: CHUNK_BYTES })) {
		consumeChunk(decoding, chunk, parts);
	}
	return finishDecoding(decoding, parts);
}

/** The stream decoder state while one file is read. */
interface FileDecoding {
	head: Buffer;
	decoder?: TextDecoder;
}

export class IndexService implements vscode.Disposable, DefinitionSource {
	/** Metadata for the URIs the engine currently holds; no contents, no lookups. */
	private readonly indexedFiles = new Map<string, IndexedFile>();
	private readonly listeners = new Set<() => void>();
	private readonly skipped = new Map<string, IndexSkipReason>();
	/** Explicitly opened ECUC buffers; they win over disk and bypass the size cap. */
	private readonly openDocuments = new Map<string, () => string>();
	private readonly disposables: vscode.Disposable[] = [];
	private readonly pending = new Map<string, ReturnType<typeof setTimeout>>();
	private readonly latestRead = new Map<string, number>();
	private readSequence = 0;
	private rebuildCount = 0;
	private lastRebuildMs = 0;
	private readonly guard = new RebuildGuard();
	private readonly dirtyDuringBuild = new Set<string>();
	private readonly engineWorkspace: EngineWorkspace;
	private readonly status: vscode.StatusBarItem;
	private watcher?: vscode.FileSystemWatcher;
	private started = false;
	private building = false;
	private excludedCount = 0;
	private revisionValue = 0;
	private lastIndexedAt?: number;
	private lastBuildError?: string;
	private rebuildPromise?: Promise<void>;
	private rebuildQueued = false;
	private readonly stableUntil = new Map<string, number>();
	private readonly cacheDir?: string;
	private readonly cacheKey?: string;
	private readonly cacheDebounceMs: number;
	private readonly windowBytes: number;
	private cacheWriteTimer?: ReturnType<typeof setTimeout>;
	private cacheWriteDirty = false;
	private cacheWriteQueue: Promise<void> = Promise.resolve();
	private restoreAttempted = false;
	private buildGeneration = 0;
	private lastBuildIncomplete = false;
	private readonly log?: (line: string) => void;
	/** Current user-demand set; derived, never persisted. */
	private demand = new Set<string>();
	private demandRoot?: string;
	private demandTargets = new Set<string>();
	private demandTruncated = false;
	private demandRevisionValue = 0;
	private demandLoggedKey?: string;
	private demandExtendFile?: FileIndex;
	private lastBatchPriority: 'demand' | 'background' = 'background';
	/** Non-excluded `.arxml` discovered by the last build, for sibling demand. */
	private readonly knownCandidates = new Set<string>();

	constructor(engine: WorkspaceEngine, options: IndexServiceOptions = {}) {
		this.cacheDir = options.cacheDir;
		this.cacheKey = options.cacheKey;
		this.cacheDebounceMs = options.cacheDebounceMs ?? DEBOUNCE_MS;
		this.windowBytes = options.windowBytes ?? WINDOW_BYTES;
		this.log = options.log;
		this.engineWorkspace = new EngineWorkspace(engine, (uris) => this.reloadTexts(uris));
		this.status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
		this.status.command = 'vscode-arxml-scope.cycleCrossFileRules';
		this.disposables.push(this.status);
	}

	/** Starts the watcher and the first build. Does not await the build. */
	start(): void {
		if (this.started) {
			return;
		}
		this.started = true;
		// The listener must exist even when the index starts disabled; otherwise
		// enabling the setting could never revive it without a window reload.
		this.disposables.push(
			vscode.workspace.onDidChangeConfiguration((event) => {
				if (event.affectsConfiguration('arxmlScope.index')) {
					void this.onConfigurationChanged().catch(() => {
						this.building = false;
						this.updateStatus();
					});
				} else if (event.affectsConfiguration('arxmlScope.validation')) {
					this.updateStatus();
				}
			})
		);
		if (indexSettings().enabled) {
			this.startWatcher();
		}
		void this.rebuild().catch(() => {
			// `runRebuild` already keeps the previous index on a read failure; this
			// catch only removes the unhandled-rejection tail from the fire-and-forget start.
			this.building = false;
			this.updateStatus();
		});
	}

	/** Monotonic engine-mirror revision; providers use it only as a cache key. */
	get revision(): number {
		return this.revisionValue;
	}

	/** Revision of the derived demand set; increments whenever its priority order changes. */
	get demandRevision(): number {
		return this.demandRevisionValue;
	}

	/** The current demand set: opened/saved file, its directory siblings, then related targets. */
	demandSet(): Set<string> {
		return new Set(this.demand);
	}

	/** Build progress with the demand class visible; progress only, never persisted. */
	progress(): IndexProgress {
		let demandPending = 0;
		for (const key of this.demand) {
			if (!this.indexedFiles.has(key)) {
				demandPending++;
			}
		}
		return {
			priority: demandPending > 0 ? 'demand' : 'background',
			demandPending,
			demandFiles: this.demand.size
		};
	}

	/**
	 * Marks one file as the user's current demand: the file plus same-package
	 * siblings matching the index globs, capped at `DEMAND_MAX_FILES`.
	 */
	prioritize(uri: vscode.Uri): void {
		const key = uri.toString();
		if (this.demandRoot !== key) {
			this.demandRoot = key;
			this.demandTargets = new Set();
			this.demandExtendFile = undefined;
		}
		this.recomputeDemand();
		const indexed = this.indexedFiles.get(key);
		if (indexed !== undefined) {
			this.scheduleDemandExtension(key, indexed.file);
		}
		if (this.knownCandidates.size === 0) {
			void this.discoverDemandCandidates(key);
		}
	}

	lineStartsFor(file: string): readonly number[] | undefined {
		return this.indexedFiles.get(file)?.lineStarts;
	}

	/** The current index counts, for the status bar and the extension API. */
	stats(): IndexStats {
		let elements = 0;
		let references = 0;
		let definitions = 0;
		const packages = new Set<string>();
		for (const file of this.indexedFiles.values()) {
			elements += file.elements;
			references += file.references;
			definitions += file.definitions;
			for (const path of file.packages) {
				packages.add(path);
			}
		}
		return { files: this.indexedFiles.size, elements, references, definitions, packages: packages.size };
	}

	/** Number of URIs the engine currently holds. */
	get size(): number {
		return this.indexedFiles.size;
	}

	/**
	 * Marks a save whose projection is already current; the watcher fire for the
	 * same save is then ignored.
	 */
	markProjectionStable(uri: vscode.Uri): void {
		this.stableUntil.set(uri.toString(), Date.now() + STABLE_SAVE_MS);
		this.prioritize(uri);
	}

	statusText(): string {
		return this.status.text;
	}

	/** Engine-only: unavailable always means no answer, never a local fallback. */
	async definitionEntryAsync(rawPath: string): Promise<IndexDefinition | undefined> {
		return this.engineWorkspace.definitionEntry(rawPath);
	}

	/** The engine workspace snapshot, read-only for validation. */
	async snapshotAsync(): Promise<readonly FileIndex[]> {
		return this.engineWorkspace.snapshot();
	}

	/** Parses an open document through the engine. */
	async fileIndexAsync(uri: vscode.Uri, text: string): Promise<FileIndex> {
		return this.engineWorkspace.parse(uri.toString(), text);
	}

	async resolveTargetAsync(
		targetPath: string,
		targetDest?: string,
		sourceFile?: string
	): Promise<ElementResolution> {
		return this.engineWorkspace.resolveTarget(targetPath, targetDest, sourceFile);
	}

	async referencesForAsync(target: IndexElement): Promise<IndexReference[]> {
		return this.engineWorkspace.referencesFor(target);
	}

	async definitionUsersAsync(definitionPath: string): Promise<Array<IndexElement | IndexReference>> {
		return this.engineWorkspace.definitionUsers(definitionPath);
	}

	/** The cross-file details one node row needs: its definition and ambiguous count. */
	async definitionDetailsAsync(definitionRef: string): Promise<{
		definition?: DefinitionInfo;
		definitionCount?: number;
	}> {
		if (definitionRef === '') {
			return {};
		}
		const definition = await this.engineWorkspace.definition(definitionRef);
		if (definition !== undefined) {
			return { definition };
		}
		const count = await this.engineWorkspace.definitionCandidateCount(definitionRef);
		return count >= 2 ? { definitionCount: count } : {};
	}

	/**
	 * Resolves after every queued engine workspace operation has run. With a
	 * `timeoutMs`, it resolves `false` once the bound is spent so callers can
	 * proceed with whatever the engine has and report the queue as busy.
	 */
	async whenEngineIndexSynced(options?: { timeoutMs?: number }): Promise<boolean> {
		const idle = this.engineWorkspace.whenIdle();
		const timeoutMs = options?.timeoutMs;
		if (timeoutMs === undefined) {
			await idle;
			await this.flushCache();
			return true;
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timedOut = new Promise<boolean>((resolve) => {
			timer = setTimeout(() => resolve(false), timeoutMs);
		});
		try {
			const synced = await Promise.race([idle.then(() => true), timedOut]);
			if (synced) {
				await this.flushCache();
			}
			return synced;
		} finally {
			if (timer !== undefined) {
				clearTimeout(timer);
			}
		}
	}

	/** Rebuilds every file. Concurrent calls supersede the active build between windows. */
	async rebuild(): Promise<void> {
		this.buildGeneration++;
		this.rebuildQueued = true;
		if (this.rebuildPromise !== undefined) {
			return this.rebuildPromise;
		}
		this.rebuildPromise = (async () => {
			let ran: number | undefined;
			while (this.rebuildQueued || ran !== this.buildGeneration) {
				this.rebuildQueued = false;
				const generation = this.buildGeneration;
				ran = generation;
				await this.runRebuild(generation);
			}
			await this.flushCache();
		})().finally(() => {
			this.rebuildPromise = undefined;
		});
		return this.rebuildPromise;
	}

	/**
	 * Tracks an explicitly opened ECUC buffer. While tracked, the buffer's text is
	 * indexed even above `arxmlScope.index.maxFileSizeMB`; closing it returns the file
	 * to the background discovery rules.
	 */
	registerOpenDocument(uri: vscode.Uri, text: () => string): vscode.Disposable {
		const key = uri.toString();
		this.openDocuments.set(key, text);
		this.prioritize(uri);
		// Index immediately so cross-file features are usable as soon as the editor opens.
		void this.reindexFile(uri).catch(() => undefined);
		return new vscode.Disposable(() => {
			if (this.openDocuments.get(key) !== text) {
				return;
			}
			this.openDocuments.delete(key);
			void this.reindexFile(uri).catch(() => undefined);
		});
	}

	/** Reindexes exactly one file; used by the watcher and the rebuild drain. */
	async reindexFile(uri: vscode.Uri, publish = true): Promise<void> {
		const settings = indexSettings();
		if (!indexesFile(uri, settings)) {
			this.dropUnindexed(uri, publish);
			return;
		}
		const readGeneration = this.guard.beginRead();
		const key = uri.toString();
		const readToken = ++this.readSequence;
		this.latestRead.set(key, readToken);
		let completed = false;
		try {
			const { file, stamp } = await this.readIndex(uri, settings.maxBytes);
			completed = this.applyReadResult(uri, file, stamp, readGeneration, publish, key, readToken);
		} catch (error) {
			completed = this.applyReadFailure(uri, error, readGeneration, publish, key, readToken);
		} finally {
			if (this.latestRead.get(key) === readToken) {
				this.latestRead.delete(key);
			}
		}
		if (completed) {
			this.finishReindex(publish);
		}
	}

	/** The open document's text, else the file read from disk. */
	private async readIndex(
		uri: vscode.Uri,
		maxBytes: number
	): Promise<{ file: FileIndex; stamp: FileStamp }> {
		const key = uri.toString();
		const stamp = (await this.stampFor(uri)) ?? OPEN_BUFFER_STAMP;
		const text = await this.readText(uri, maxBytes);
		const file = await this.engineWorkspace.load(key, text, this.demand.has(key) ? 'demand' : undefined);
		return { file, stamp };
	}

	/** Disk identity, or the open-buffer sentinel so a buffer is never stamp-reused. */
	private async stampFor(uri: vscode.Uri): Promise<FileStamp | undefined> {
		const key = uri.toString();
		if (this.isOpenBuffer(key)) {
			return OPEN_BUFFER_STAMP;
		}
		try {
			const stat = await fs.stat(uri.fsPath);
			return { mtimeMs: stat.mtimeMs, size: stat.size };
		} catch {
			return undefined;
		}
	}

	private isOpenBuffer(key: string): boolean {
		if (this.openDocuments.has(key)) {
			return true;
		}
		return vscode.workspace.textDocuments.some((document) => document.uri.toString() === key);
	}

	/** Reads one indexed file's text; an open document wins over the saved copy. */
	private async readText(uri: vscode.Uri, maxBytes: number): Promise<string> {
		const tracked = this.openDocuments.get(uri.toString());
		if (tracked !== undefined) {
			// An explicitly opened ECUC editor is not a background discovery hit: its
			// buffer is indexed regardless of `maxFileSizeMB`.
			await fs.stat(uri.fsPath);
			return tracked();
		}
		const open = vscode.workspace.textDocuments.find((document) => document.uri.toString() === uri.toString());
		if (open !== undefined) {
			// A deleted file must not be resurrected from a lingering editor buffer.
			await fs.stat(uri.fsPath);
			const text = open.getText();
			if (Buffer.byteLength(text) > maxBytes) {
				throw new IndexSkipError('too-large');
			}
			return text;
		}
		return readSourceText(uri, maxBytes);
	}

	/** Re-reads indexed URIs after an engine restart; unreadable files are dropped. */
	private async reloadTexts(uris: readonly string[]): Promise<Array<{ uri: string; text: string }>> {
		const settings = indexSettings();
		const texts: Array<{ uri: string; text: string }> = [];
		let dropped = false;
		for (const uri of uris) {
			try {
				texts.push({ uri, text: await this.readText(vscode.Uri.parse(uri), settings.maxBytes) });
			} catch {
				this.dropIndexed(uri);
				dropped = true;
			}
		}
		if (dropped) {
			this.notify();
		}
		return texts;
	}

	/** Not indexable: drop any stale entry and publish only when it existed. */
	private dropUnindexed(uri: vscode.Uri, publish: boolean): void {
		const key = uri.toString();
		if (!this.indexedFiles.has(key) && !this.skipped.has(key)) {
			return;
		}
		this.dropIndexed(key);
		void this.engineWorkspace.remove(key);
		if (publish) {
			this.publish();
		}
	}

	/** Stores a fresh read; `false` when a rebuild superseded it. */
	private applyReadResult(
		uri: vscode.Uri,
		file: FileIndex,
		stamp: FileStamp,
		generation: number,
		publish: boolean,
		key: string,
		readToken: number
	): boolean {
		if (this.guard.isStale(generation)) {
			this.deferStaleRead(uri, publish, key, readToken);
			return false;
		}
		this.storeReadResult(uri, file, stamp);
		return true;
	}

	/** Records a fresh read failure; `false` when a rebuild superseded it. */
	private applyReadFailure(
		uri: vscode.Uri,
		error: unknown,
		generation: number,
		publish: boolean,
		key: string,
		readToken: number
	): boolean {
		if (this.guard.isStale(generation)) {
			this.deferStaleRead(uri, publish, key, readToken);
			return false;
		}
		this.recordReadFailure(uri, error);
		return true;
	}

	/**
	 * A rebuild started while this read was in flight; the rebuild or its
	 * late-drain pass must re-read the file instead of accepting this copy.
	 * A newer read for the same key already covers it: deferring again would
	 * make the drain read the key twice.
	 */
	private deferStaleRead(uri: vscode.Uri, publish: boolean, key: string, readToken: number): void {
		if (this.latestRead.get(key) !== readToken) {
			return;
		}
		this.dirtyDuringBuild.add(key);
		if (!this.building) {
			void this.reindexFile(uri, publish);
		}
	}

	private storeReadResult(uri: vscode.Uri, file: FileIndex, stamp: FileStamp): void {
		this.skipped.delete(uri.toString());
		this.recordFile(file, stamp, false);
		this.notify();
	}

	/**
	 * A deleted file is not a skipped file: remove it and keep the status quiet.
	 * Any other read failure is reported as skipped.
	 */
	private recordReadFailure(uri: vscode.Uri, error: unknown): void {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === 'ENOENT') {
			this.skipped.delete(uri.toString());
		} else {
			this.skipped.set(uri.toString(), skipReasonOf(error));
		}
		this.dropIndexed(uri.toString());
		void this.engineWorkspace.remove(uri.toString());
	}

	private finishReindex(publish: boolean): void {
		this.lastIndexedAt = Date.now();
		this.scheduleCacheWrite();
		if (publish) {
			this.publish();
		}
	}

	/** Subscribes to index changes without exposing the `vscode.EventEmitter`. */
	subscribe(listener: () => void): IndexSubscription {
		this.listeners.add(listener);
		return { dispose: () => this.listeners.delete(listener) };
	}

	dispose(): void {
		for (const timer of this.pending.values()) {
			clearTimeout(timer);
		}
		this.pending.clear();
		if (this.cacheWriteTimer !== undefined) {
			clearTimeout(this.cacheWriteTimer);
			this.cacheWriteTimer = undefined;
		}
		if (this.cacheWriteDirty) {
			this.cacheWriteDirty = false;
			this.writeCacheSync();
		}
		this.engineWorkspace.dispose();
		for (const disposable of this.disposables) {
			disposable.dispose();
		}
		this.disposables.length = 0;
	}

	private async rebuildWith(settings: IndexSettings, generation: number): Promise<boolean> {
		const snapshot = await this.collectRebuildFiles(settings, generation);
		if (!indexSettings().enabled) {
			// A disable that landed while discovery was running owns the final state.
			await this.clearDisabledIndex();
			return false;
		}
		if (!snapshot.completed) {
			return false;
		}
		await this.applyRebuildSnapshot(snapshot);
		await this.drainDirtyDuringBuild(false);
		this.lastBuildError = undefined;
		this.scheduleCacheWrite();
		return true;
	}

	private async runRebuild(generation: number): Promise<void> {
		const settings = indexSettings();
		if (!settings.enabled) {
			await this.clearDisabledIndex();
			return;
		}
		const startedAt = Date.now();
		this.beginBuilding();
		try {
			if (!this.restoreAttempted) {
				this.restoreAttempted = true;
				await this.restoreCache();
			}
			if (!indexSettings().enabled) {
				await this.clearDisabledIndex();
				return;
			}
			const completed = await this.rebuildWith(indexSettings(), generation);
			this.lastBuildIncomplete = !completed || this.buildGeneration !== generation;
			if (this.lastBuildIncomplete) {
				this.publish();
			}
		} catch (error) {
			// Discovery or an engine read failure keeps the previous index and reports
			// the outage; the finally block clears the busy state and publishes it.
			this.lastBuildError = error instanceof Error ? error.message : String(error);
		} finally {
			this.lastRebuildMs = Date.now() - startedAt;
			this.rebuildCount++;
			this.finishBuilding();
		}
	}

	/** The disabled index is empty and publishes that state immediately. */
	private async clearDisabledIndex(): Promise<void> {
		for (const timer of this.pending.values()) {
			clearTimeout(timer);
		}
		this.pending.clear();
		this.lastBuildError = undefined;
		this.resetIndex();
		this.building = false;
		this.publish();
		await this.clearCacheFile();
		await this.engineWorkspace.loadMany([]);
	}

	private async clearCacheFile(): Promise<void> {
		const target = this.cachePath();
		if (target === undefined) {
			return;
		}
		if (this.cacheWriteTimer !== undefined) {
			clearTimeout(this.cacheWriteTimer);
			this.cacheWriteTimer = undefined;
		}
		this.cacheWriteDirty = false;
		await fs.rm(target, { force: true }).catch(() => undefined);
	}

	private beginBuilding(): void {
		this.building = true;
		this.updateStatus();
		this.guard.beginRebuild();
	}

	private computeDemandBase(root: string): { base: Set<string>; truncated: boolean } {
		const rootDir = path.posix.dirname(vscode.Uri.parse(root).path);
		const candidates = new Set<string>();
		for (const key of this.knownCandidates) {candidates.add(key);}
		for (const key of this.indexedFiles.keys()) {candidates.add(key);}
		for (const key of this.openDocuments.keys()) {candidates.add(key);}
		const base = new Set<string>([root]);
		let truncated = false;
		for (const key of candidates) {
			if (key === root) {continue;}
			if (path.posix.dirname(vscode.Uri.parse(key).path) !== rootDir) {continue;}
			if (base.size >= DEMAND_MAX_FILES) {
				truncated = true;
				break;
			}
			base.add(key);
		}
		return { base, truncated };
	}

	private recomputeDemand(): void {
		const root = this.demandRoot;
		if (root === undefined) {return;}
		const { base, truncated: baseTruncated } = this.computeDemandBase(root);
		const extra = [...this.demandTargets].filter((key) => !base.has(key));
		let next: Set<string>;
		let truncated = baseTruncated;
		if (base.size + extra.length > DEMAND_MAX_FILES) {
			// Above the cap keep the opened file + its directory only.
			next = base;
			truncated = true;
		} else {
			next = new Set(base);
			for (const key of extra) {next.add(key);}
		}
		this.setDemand(root, next, truncated);
	}

	private setDemand(root: string, next: Set<string>, truncated: boolean): void {
		const changed =
			this.demandLoggedKey !== root ||
			this.demandTruncated !== truncated ||
			!sameStringSet(this.demand, next);
		this.demand = next;
		this.demandTruncated = truncated;
		if (!changed) {return;}
		this.demandRevisionValue++;
		this.demandLoggedKey = root;
		this.log?.(
			`[index] demand ${fileNameOf(root)}: ${next.size} files${truncated ? ' (truncated)' : ''} (revision ${this.demandRevisionValue})`
		);
		this.updateStatus();
	}

	private async discoverDemandCandidates(root: string): Promise<void> {
		try {
			const settings = indexSettings();
			const exclude = compileExcludes(settings.exclude);
			const uris = await vscode.workspace.findFiles('**/*.arxml');
			if (this.demandRoot !== root) {return;}
			const candidates = new Set<string>();
			for (const uri of uris) {
				if (!isExcludedUri(uri, exclude)) {
					candidates.add(uri.toString());
				}
			}
			if (candidates.size === 0) {return;}
			this.knownCandidates.clear();
			for (const key of candidates) {this.knownCandidates.add(key);}
			this.recomputeDemand();
		} catch {
			// Discovery is best-effort; a failed scan leaves the current demand set.
		}
	}

	/**
	 * Extends the demand set once the opened file is indexed with definition and
	 * reference targets the engine reports (the workspace reverse map).
	 */
	private scheduleDemandExtension(rootKey: string, file: FileIndex): void {
		if (this.demandRoot !== rootKey || this.demandExtendFile === file) {
			return;
		}
		this.demandExtendFile = file;
		void this.collectDemandTargets(file)
			.then((targets) => {
				if (this.demandRoot !== rootKey || this.demandExtendFile !== file) {
					return;
				}
				const current = this.indexedFiles.get(rootKey)?.file;
				if (current !== file) {
					// Reindexed while collecting: retry against the newest projection.
					this.demandExtendFile = undefined;
					if (current !== undefined) {
						this.scheduleDemandExtension(rootKey, current);
					}
					return;
				}
				this.demandTargets = targets;
				this.recomputeDemand();
			})
			.catch(() => {
				if (this.demandExtendFile === file) {
					this.demandExtendFile = undefined;
				}
			});
	}

	private async collectDemandTargets(file: FileIndex): Promise<Set<string>> {
		const targets = new Set<string>();
		const add = (uri: unknown): void => {
			if (typeof uri === 'string') {targets.add(uri);}
		};
		for (const reference of file.references) {
			if (reference.definitionRef !== undefined) {
				try {
					const definition = await this.engineWorkspace.definitionEntry(reference.definitionRef);
					add(definition?.file);
				} catch {
					// The engine may be restarting; demand extension is additive.
				}
			}
			if (reference.targetRawPath !== undefined) {
				try {
					const resolution = await this.engineWorkspace.resolveTarget(
						reference.targetRawPath,
						reference.targetDest,
						reference.file
					);
					if (resolution.ok) {
						add(resolution.element.file);
						for (const copy of resolution.copies) {add(copy.file);}
					}
				} catch {
					// Best-effort target lookup.
				}
			}
		}
		for (const element of file.elements) {
			try {
				for (const reference of await this.engineWorkspace.referencesFor(element)) {
					add(reference.file);
				}
			} catch {
				// Best-effort reverse lookup.
			}
		}
		for (const definition of file.definitions) {
			try {
				for (const user of await this.engineWorkspace.definitionUsers(definition.path)) {
					add(user.file);
				}
			} catch {
				// Best-effort reverse lookup.
			}
		}
		return targets;
	}

	/** Discovers and reads every indexable file without touching the live index. */
	private async collectRebuildFiles(
		settings: IndexSettings,
		generation: number
	): Promise<{
		valid: Set<string>;
		skipped: Map<string, IndexSkipReason>;
		excluded: number;
		completed: boolean;
	}> {
		const uris = await vscode.workspace.findFiles('**/*.arxml');
		uris.sort((left, right) => left.toString().localeCompare(right.toString()));
		const skipped = new Map<string, IndexSkipReason>();
		const valid = new Set<string>();
		const exclude = compileExcludes(settings.exclude);
		let excluded = 0;
		const pending: Array<{ uri: vscode.Uri; key: string; stamp: FileStamp }> = [];
		const candidates = new Set<string>();
		for (const uri of uris) {
			if (isExcludedUri(uri, exclude)) {
				excluded++;
				continue;
			}
			const key = uri.toString();
			valid.add(key);
			const open = this.isOpenBuffer(key);
			const stamp = open ? OPEN_BUFFER_STAMP : await this.stampFor(uri);
			if (stamp === undefined) {
				skipped.set(key, 'unreadable');
				continue;
			}
			if (!open && stamp.size > settings.maxBytes) {
				skipped.set(key, 'too-large');
				continue;
			}
			candidates.add(key);
			const cached = this.indexedFiles.get(key);
			if (!open && cached !== undefined && sameStamp(cached.stamp, stamp)) {
				if (cached.restored) {
					this.indexedFiles.set(key, { ...cached, restored: false });
				}
				continue;
			}
			pending.push({ uri, key, stamp });
		}
		this.knownCandidates.clear();
		for (const key of candidates) {this.knownCandidates.add(key);}
		// Discovery may add same-package files to the current demand set; recompute
		// the head before the first batch, never restarting the build.
		if (this.demandRoot !== undefined) {this.recomputeDemand();}

		// Only a build with no existing workspace entries needs to reset the engine;
		// an incremental build keeps unchanged projections and appends/overwrites.
		let resetPending = this.indexedFiles.size === 0;
		if (pending.length === 0 && resetPending) {
			await this.engineWorkspace.loadMany([], true, 'background');
			resetPending = false;
		}

		const taken = new Set<string>();
		let backgroundCursor = 0;
		let demandHead: Array<{ uri: vscode.Uri; key: string; stamp: FileStamp }> = pending.filter(
			(item) => this.demand.has(item.key)
		);
		let demandSeen = this.demandRevisionValue;
		const refreshDemandHead = (): void => {
			if (demandSeen === this.demandRevisionValue) {return;}
			demandSeen = this.demandRevisionValue;
			demandHead = pending.filter((item) => !taken.has(item.key) && this.demand.has(item.key));
		};
		const takeNext = ():
			| { item: { uri: vscode.Uri; key: string; stamp: FileStamp }; priority: 'demand' | 'background' }
			| undefined => {
			refreshDemandHead();
			while (demandHead.length > 0) {
				const item = demandHead.shift();
				if (item !== undefined && !taken.has(item.key)) {
					taken.add(item.key);
					return { item, priority: 'demand' };
				}
			}
			while (backgroundCursor < pending.length && taken.has(pending[backgroundCursor].key)) {
				backgroundCursor++;
			}
			const item = pending[backgroundCursor];
			if (item === undefined) {return undefined;}
			backgroundCursor++;
			taken.add(item.key);
			return { item, priority: 'background' };
		};

		// A window's reads/loads are submitted as <= 4 MiB batches so demand can
		// preempt between batches; `buildGeneration` stays the only cancellation.
		const batchBytes = Math.max(1, Math.min(this.windowBytes, BATCH_BYTES));
		let completed = true;
		let batch: Array<{ uri: vscode.Uri; key: string; stamp: FileStamp; text: string }> = [];
		let batchChars = 0;
		let batchPriority: 'demand' | 'background' = 'background';
		const flushBatch = async (): Promise<boolean> => {
			if (batch.length === 0) {
				return true;
			}
			if (this.buildGeneration !== generation) {
				return false;
			}
			const entries = batch;
			batch = [];
			batchChars = 0;
			this.lastBatchPriority = batchPriority;
			let loaded: FileIndex[];
			try {
				loaded = await this.engineWorkspace.loadMany(
					entries.map((entry) => ({ uri: entry.key, text: entry.text })),
					resetPending,
					batchPriority
				);
				resetPending = false;
			} catch (error) {
				for (const entry of entries) {
					skipped.set(entry.key, skipReasonOf(error));
				}
				return this.buildGeneration === generation;
			}
			const byUri = new Map(loaded.map((file) => [file.uri, file]));
			for (const entry of entries) {
				const file = byUri.get(entry.key);
				if (file === undefined) {
					skipped.set(entry.key, 'unreadable');
					continue;
				}
				this.skipped.delete(entry.key);
				this.recordFile(file, entry.stamp, false);
			}
			// A completed batch is immediately queryable; its stamps let a later
			// build skip these files even if this build is superseded.
			this.publish();
			this.notify();
			return this.buildGeneration === generation;
		};

		while (true) {
			if (this.buildGeneration !== generation) {
				completed = false;
				break;
			}
			const next = takeNext();
			if (next === undefined) {break;}
			let text: string;
			try {
				text = await this.readText(next.item.uri, settings.maxBytes);
			} catch (error) {
				skipped.set(next.item.key, skipReasonOf(error));
				continue;
			}
			const size = text.length;
			const priority: 'demand' | 'background' = this.demand.has(next.item.key)
				? 'demand'
				: 'background';
			if (batch.length > 0 && (priority !== batchPriority || batchChars + size > batchBytes)) {
				if (!(await flushBatch())) {
					completed = false;
					break;
				}
			}
			if (batch.length === 0) {
				batchPriority = priority;
			}
			batch.push({ ...next.item, text });
			batchChars += size;
			if (batchChars >= batchBytes) {
				if (!(await flushBatch())) {
					completed = false;
					break;
				}
			}
		}
		if (completed && batch.length > 0) {
			if (!(await flushBatch())) {
				completed = false;
			}
		}
		return {
			valid,
			skipped,
			excluded,
			completed: completed && this.buildGeneration === generation
		};
	}

	/** Drops removed/excluded/skipped entries after a complete build and reports skips. */
	private async applyRebuildSnapshot(snapshot: {
		valid: ReadonlySet<string>;
		skipped: Map<string, IndexSkipReason>;
		excluded: number;
	}): Promise<void> {
		this.excludedCount = snapshot.excluded;
		const removed: string[] = [];
		for (const key of this.indexedFiles.keys()) {
			if (!snapshot.valid.has(key) || snapshot.skipped.has(key)) {
				removed.push(key);
			}
		}
		for (const key of removed) {
			this.indexedFiles.delete(key);
		}
		for (const key of removed) {
			await this.engineWorkspace.remove(key);
		}
		this.revisionValue++;
		this.skipped.clear();
		for (const [uri, reason] of snapshot.skipped) {
			this.skipped.set(uri, reason);
		}
		this.notify();
	}

	/**
	 * Saves that landed while the rebuild was reading must not be lost to the
	 * fresh snapshot; apply those files on top of it.
	 */
	private async drainDirtyDuringBuild(publish: boolean): Promise<void> {
		const dirty = [...this.dirtyDuringBuild];
		this.dirtyDuringBuild.clear();
		for (const key of dirty) {
			// Anything marked before this read starts is covered by the fresh read.
			this.dirtyDuringBuild.delete(key);
			await this.reindexFile(vscode.Uri.parse(key), publish);
		}
	}

	/**
	 * A read that began before this rebuild can finish after the drain. Once the
	 * building flag is down, reindex those files again so the newest content wins.
	 */
	private finishBuilding(): void {
		const late = [...this.dirtyDuringBuild];
		this.dirtyDuringBuild.clear();
		this.building = false;
		for (const key of late) {
			void this.reindexFile(vscode.Uri.parse(key), true);
		}
		this.lastIndexedAt = Date.now();
		this.publish();
		this.notify();
	}

	private startWatcher(): void {
		if (this.watcher !== undefined) {
			return;
		}
		this.watcher = vscode.workspace.createFileSystemWatcher('**/*.arxml');
		this.disposables.push(
			this.watcher,
			this.watcher.onDidCreate((uri) => this.schedule(uri)),
			this.watcher.onDidChange((uri) => this.schedule(uri)),
			this.watcher.onDidDelete((uri) => this.remove(uri))
		);
	}

	/** Consumes a live stable-save mark; false means the file still needs a reindex. */
	private consumeStable(key: string): boolean {
		const until = this.stableUntil.get(key);
		if (until === undefined) {
			return false;
		}
		this.stableUntil.delete(key);
		return !this.building && until >= Date.now() && this.indexedFiles.has(key);
	}

	private schedule(uri: vscode.Uri): void {
		if (!isIndexableUri(uri)) {
			return;
		}
		// A watcher change is a save/edit of the user's file: prioritize it.
		this.prioritize(uri);
		const key = uri.toString();
		if (this.consumeStable(key)) {
			return;
		}
		if (this.building) {
			this.dirtyDuringBuild.add(key);
		}
		this.scheduleReindex(uri, key);
	}

	/** Debounces one watcher change into a single reindex. */
	private scheduleReindex(uri: vscode.Uri, key: string): void {
		const existing = this.pending.get(key);
		if (existing !== undefined) {
			clearTimeout(existing);
		}
		this.pending.set(
			key,
			setTimeout(() => {
				this.pending.delete(key);
				void this.reindexFile(uri);
			}, DEBOUNCE_MS)
		);
	}

	private remove(uri: vscode.Uri): void {
		const key = uri.toString();
		this.markDirtyDuringBuild(key);
		this.clearPendingTimer(key);
		if (this.discardIndexedFile(key)) {
			void this.engineWorkspace.remove(key);
			this.lastIndexedAt = Date.now();
			this.publish();
		}
	}

	/** The index/watch bookkeeping for one key, without status effects. */
	private markDirtyDuringBuild(key: string): void {
		if (this.building) {
			this.dirtyDuringBuild.add(key);
		}
	}

	private clearPendingTimer(key: string): void {
		const timer = this.pending.get(key);
		if (timer !== undefined) {
			clearTimeout(timer);
			this.pending.delete(key);
		}
	}

	/** Removes the file from both the index and the skipped list; true when either held it. */
	private discardIndexedFile(key: string): boolean {
		const wasSkipped = this.skipped.delete(key);
		const removed = this.indexedFiles.delete(key);
		if (removed) {
			this.revisionValue++;
			this.notify();
		}
		return removed || wasSkipped;
	}

	private async onConfigurationChanged(): Promise<void> {
		const settings = indexSettings();
		if (!settings.enabled) {
			await this.clearDisabledIndex();
			return;
		}
		this.startWatcher();
		await this.rebuild();
	}

	private notify(): void {
		for (const listener of this.listeners) {
			listener();
		}
	}

	private resetIndex(): void {
		this.indexedFiles.clear();
		this.skipped.clear();
		this.excludedCount = 0;
		this.revisionValue++;
		this.notify();
	}

	private recordFile(file: FileIndex, stamp: FileStamp, restored = false): void {
		this.indexedFiles.set(file.uri, {
			lineStarts: file.lineStarts ?? [],
			elements: file.elements.length,
			references: file.references.length,
			definitions: file.definitions.length,
			packages: file.packages,
			file,
			stamp,
			restored
		});
		this.revisionValue++;
		if (this.demandRoot === file.uri && !restored) {
			this.scheduleDemandExtension(file.uri, file);
		}
	}

	/** Test/API view: whether the last rebuild was superseded before all windows. */
	get lastIncomplete(): boolean {
		return this.lastBuildIncomplete;
	}

	/** True until the active build or its queued successor has completed every window. */
	get rebuildIncomplete(): boolean {
		return this.building || this.lastBuildIncomplete;
	}

	/** Flush the persisted projection cache now instead of waiting for the debounce. */
	flushCache(): Promise<void> {
		if (this.cacheWriteTimer !== undefined) {
			clearTimeout(this.cacheWriteTimer);
			this.cacheWriteTimer = undefined;
		}
		if (this.cachePath() === undefined || !this.cacheWriteDirty) {
			return this.cacheWriteQueue;
		}
		this.cacheWriteDirty = false;
		this.cacheWriteQueue = this.cacheWriteQueue
			.then(() => this.writeCache())
			.catch(() => {
				this.cacheWriteDirty = true;
			});
		return this.cacheWriteQueue;
	}

	private cachePath(): string | undefined {
		if (this.cacheDir === undefined) {
			return undefined;
		}
		const key = this.cacheKey ?? workspaceSetKey();
		return path.join(this.cacheDir, 'workspace-index', `${key}.jsonl`);
	}

	private scheduleCacheWrite(): void {
		if (this.cachePath() === undefined) {
			return;
		}
		this.cacheWriteDirty = true;
		if (this.cacheWriteTimer !== undefined) {
			clearTimeout(this.cacheWriteTimer);
		}
		this.cacheWriteTimer = setTimeout(() => {
			this.cacheWriteTimer = undefined;
			void this.flushCache();
		}, this.cacheDebounceMs);
	}

	/** Atomically writes one JSONL record per file (temp + rename, streamed). */
	private async writeCache(): Promise<void> {
		const target = this.cachePath();
		if (target === undefined) {
			return;
		}
		await fs.mkdir(path.dirname(target), { recursive: true });
		const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
		const handle = await fs.open(temp, 'w');
		try {
			for (const [uri, entry] of this.indexedFiles) {
				if (entry.stamp.mtimeMs === OPEN_BUFFER_STAMP.mtimeMs && entry.stamp.size === OPEN_BUFFER_STAMP.size) {
					continue;
				}
				const record: CachedRecord = {
					version: CACHE_VERSION,
					uri,
					stamp: entry.stamp,
					file: entry.file
				};
				await handle.write(`${JSON.stringify(record)}\n`);
			}
			await handle.close();
			await fs.rename(temp, target);
		} catch (error) {
			await handle.close().catch(() => undefined);
			await fs.rm(temp, { force: true }).catch(() => undefined);
			throw error;
		}
	}

	/** Synchronous fallback for disposal so the next activation sees this build. */
	private writeCacheSync(): void {
		const target = this.cachePath();
		if (target === undefined) {
			return;
		}
		const temp = `${target}.${process.pid}.${Date.now()}.sync.tmp`;
		try {
			mkdirSync(path.dirname(target), { recursive: true });
			const fd = openSync(temp, 'w');
			try {
				for (const [uri, entry] of this.indexedFiles) {
					if (
						entry.stamp.mtimeMs === OPEN_BUFFER_STAMP.mtimeMs &&
						entry.stamp.size === OPEN_BUFFER_STAMP.size
					) {
						continue;
					}
					const record: CachedRecord = {
						version: CACHE_VERSION,
						uri,
						stamp: entry.stamp,
						file: entry.file
					};
					writeSync(fd, `${JSON.stringify(record)}\n`);
				}
			} finally {
				closeSync(fd);
			}
			renameSync(temp, target);
		} catch {
			// Best effort on shutdown; the next build rewrites the cache.
		}
	}

	/** Streams a cached projection set back into the engine without reading text. */
	private async restoreCache(): Promise<void> {
		const source = this.cachePath();
		if (source === undefined) {
			return;
		}
		try {
			await fs.access(source);
		} catch {
			return;
		}
		const lines = readline.createInterface({
			input: createReadStream(source, { encoding: 'utf8' }),
			crlfDelay: Infinity
		});
		let batch: FileIndex[] = [];
		let restoredAny = false;
		const restoredKeys: string[] = [];
		const flushBatch = async (): Promise<void> => {
			if (batch.length === 0) {
				return;
			}
			const files = batch;
			batch = [];
			await this.engineWorkspace.upsert(files);
		};
		try {
			for await (const line of lines) {
				if (line.trim().length === 0) {
					continue;
				}
				let record: Partial<CachedRecord>;
				try {
					record = JSON.parse(line) as Partial<CachedRecord>;
				} catch {
					continue;
				}
				const stamp = record.stamp;
				const file = record.file;
				if (
					record.version !== CACHE_VERSION ||
					typeof record.uri !== 'string' ||
					file === undefined ||
					file.uri !== record.uri ||
					!Array.isArray(file.elements) ||
					!Array.isArray(file.references) ||
					!Array.isArray(file.definitions) ||
					!Array.isArray(file.packages) ||
					stamp === undefined ||
					typeof stamp.mtimeMs !== 'number' ||
					typeof stamp.size !== 'number' ||
					!Number.isFinite(stamp.mtimeMs) ||
					!Number.isFinite(stamp.size)
				) {
					continue;
				}
				this.indexedFiles.set(file.uri, {
					lineStarts: file.lineStarts ?? [],
					elements: file.elements.length,
					references: file.references.length,
					definitions: file.definitions.length,
					packages: file.packages,
					file,
					stamp: { mtimeMs: stamp.mtimeMs, size: stamp.size, ...(stamp.hash ? { hash: stamp.hash } : {}) },
					restored: true
				});
				restoredKeys.push(file.uri);
				batch.push(file);
				restoredAny = true;
				if (batch.length >= RESTORE_BATCH_FILES) {
					await flushBatch();
				}
			}
			await flushBatch();
		} catch {
			// A corrupt cache or failed upsert drops only unverified restores; the
			// normal rebuild re-reads those files.
			restoredAny = false;
			for (const key of restoredKeys) {
				if (this.indexedFiles.get(key)?.restored === true) {
					this.indexedFiles.delete(key);
				}
			}
		} finally {
			lines.close();
		}
		if (restoredAny) {
			this.revisionValue++;
			this.notify();
		}
	}

	private dropIndexed(key: string): void {
		this.discardIndexedFile(key);
	}

	private publish(): void {
		this.updateStatus();
	}

	private updateStatus(): void {
		const settings = indexSettings();
		const stats = this.stats();
		if (this.lastBuildError !== undefined && !this.building) {
			this.status.text = '$(warning) ARXML Scope: index unavailable';
			this.status.tooltip = `The Rust engine could not build the workspace index: ${this.lastBuildError}\nClick to cycle cross-file checks; run ARXML Scope: Rebuild Workspace Index to retry.`;
			this.status.show();
			return;
		}
		if (this.shouldHideStatus(settings, stats)) {
			this.status.hide();
			this.status.text = '';
			return;
		}
		const mode = crossFileRulesSetting();
		this.status.text = statusBarText(stats, this.building, crossFileModeLabel(mode, stats.definitions));
		this.status.tooltip = this.statusTooltip(stats, mode);
		this.status.show();
	}

	/** Hidden while disabled, and on a window with nothing to report. */
	private shouldHideStatus(settings: IndexSettings, stats: IndexStats): boolean {
		return !settings.enabled || this.hasNothingToReport(stats);
	}

	/**
	 * A skipped file is a report even when nothing was indexed: keep the item
	 * so the tooltip can name the reason.
	 */
	private hasNothingToReport(stats: IndexStats): boolean {
		return !this.building && stats.files === 0 && this.noReportableWork();
	}

	private noReportableWork(): boolean {
		return this.skipped.size === 0 && workspaceFoldersExist();
	}

	private statusTooltip(stats: IndexStats, mode: ReturnType<typeof crossFileRulesSetting>): string {
		const lines = baseStatusLines(stats, mode);
		this.appendSkippedLine(lines);
		if (this.excludedCount > 0) {
			lines.push(excludedBySettingText(this.excludedCount));
		}
		this.appendUpdatedLine(lines);
		const progress = this.progress();
		if (progress.demandFiles > 0) {
			lines.push(
				`Demand: ${progress.demandFiles} files, ${progress.demandPending} pending (${progress.priority})${this.demandTruncated ? ' - truncated' : ''}`
			);
		}
		lines.push(`Rebuilds: ${this.rebuildCount}, last rebuild ${this.lastRebuildMs}ms`);
		lines.push('Click to cycle cross-file checks; run ARXML Scope: Rebuild Workspace Index to rebuild.');
		return lines.join('\n');
	}

	private appendSkippedLine(lines: string[]): void {
		if (this.skipped.size === 0) {
			return;
		}
		const maxMegabytes = Math.round(indexSettings().maxBytes / (1024 * 1024));
		for (const line of skippedText([...this.skipped], maxMegabytes)) {
			lines.push(line);
		}
	}

	private appendUpdatedLine(lines: string[]): void {
		if (this.lastIndexedAt !== undefined) {
			lines.push(`Updated ${new Date(this.lastIndexedAt).toLocaleTimeString()}`);
		}
	}
}

const CHUNK_BYTES = 64 * 1024;

function workspaceFoldersExist(): boolean {
	return (vscode.workspace.workspaceFolders?.length ?? 0) > 0;
}

/** The short cross-file label shown after the indexed file count. */
function crossFileModeLabel(mode: ReturnType<typeof crossFileRulesSetting>, definitions: number): string | undefined {
	if (mode === 'always') {
		return 'cross-file checks always';
	}
	if (mode === 'never') {
		return 'cross-file checks off';
	}
	return definitions === 0 ? 'cross-file checks off (no project)' : undefined;
}

/** The tooltip's cross-file sentence, which spells out the resolved mode. */
function crossFileSummary(mode: ReturnType<typeof crossFileRulesSetting>, definitions: number): string {
	if (mode === 'always') {
		return 'always';
	}
	if (mode === 'never') {
		return 'never';
	}
	return definitions === 0 ? 'off (no project)' : 'auto';
}

function baseStatusLines(stats: IndexStats, mode: ReturnType<typeof crossFileRulesSetting>): string[] {
	return [
		`${fileCountText(stats.files)} indexed`,
		`${stats.elements} elements, ${stats.references} references, ${stats.definitions} definitions`,
		`${stats.packages} packages`,
		`Cross-file checks: ${crossFileSummary(mode, stats.definitions)}`,
	];
}

/** One reason per file, grouped by reason; five names per reason, then a count. */
function skippedText(entries: ReadonlyArray<[string, IndexSkipReason]>, maxMegabytes: number): string[] {
	const groups = new Map<string, string[]>();
	for (const [uri, reason] of entries) {
		const label = skipReasonLabel(reason, maxMegabytes);
		const names = groups.get(label) ?? [];
		names.push(fileNameOf(uri));
		groups.set(label, names);
	}
	return [...groups].map(([label, names]) => {
		const shown = names.slice(0, 5).join(', ');
		const more = names.length > 5 ? ` and ${names.length - 5} more` : '';
		return `Skipped: ${shown}${more} (${label})`;
	});
}

/** The one reason that applied, with the configured threshold for the size cap. */
function skipReasonLabel(reason: IndexSkipReason, maxMegabytes: number): string {
	if (reason === 'too-large') {
		return `over arxmlScope.index.maxFileSizeMB = ${maxMegabytes} MB`;
	}
	return reason === 'unsupported-encoding' ? 'unsupported encoding' : 'unreadable';
}

function excludedBySettingText(count: number): string {
	return `${count} file${count === 1 ? '' : 's'} excluded by arxmlScope.index.exclude`;
}

/** The last path segment of a URI, for the skipped-file tooltip. */
function fileNameOf(uri: string): string {
	const withoutQuery = uri.split(/[?#]/)[0];
	const segments = withoutQuery.split('/');
	const last = segments[segments.length - 1];
	if (last === undefined || last === '') {
		return uri;
	}
	try {
		return decodeURIComponent(last);
	} catch {
		return last;
	}
}
