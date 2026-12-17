/**
 * The host-side client for the engine's workspace index.
 *
 * The engine owns every workspace lookup. This class only serializes calls,
 * batches bulk loads, and replays the indexed files when the engine process is
 * replaced: it keeps the URIs, not a TypeScript copy of their contents.
 */
import type {
	DefinitionInfo,
	FileIndex,
	IndexDefinition,
	IndexElement,
	IndexReference
} from '../../core/index/indexModel';
import type { ElementResolution } from '../../core/index/workspaceView';
import type { WorkPriority } from './engineClient';
import type { CoreEngine } from './coreEngine';

/** The workspace-index surface the engine must expose. `CoreEngine` implements it. */
export type WorkspaceEngine = Pick<
	CoreEngine,
	| 'loadWorkspace'
	| 'loadWorkspaceMany'
	| 'upsertWorkspace'
	| 'parseWorkspaceFile'
	| 'workspaceSnapshot'
	| 'removeWorkspace'
	| 'resolveWorkspaceTarget'
	| 'workspaceReferencesFor'
	| 'workspaceDefinition'
	| 'workspaceDefinitionEntry'
	| 'workspaceDefinitionCandidateCount'
	| 'workspaceDefinitionUsers'
	| 'onDidChangeState'
>;

/** Reloads the text of indexed URIs, for replay after an engine restart. */
type WorkspaceReload = (uris: readonly string[]) => Promise<Array<{ uri: string; text: string }>>;

/** Keep each bulk-load frame well under the 64 MiB protocol limit. */
const LOAD_BATCH_CHARS = 4 * 1024 * 1024;

function overflowsBatch(
	batch: readonly { uri: string; text: string }[],
	chars: number,
	text: string
): boolean {
	return batch.length > 0 && chars + text.length > LOAD_BATCH_CHARS;
}

function batchTexts(
	files: readonly { uri: string; text: string }[]
): Array<Array<{ uri: string; text: string }>> {
	const batches: Array<Array<{ uri: string; text: string }>> = [];
	let batch: Array<{ uri: string; text: string }> = [];
	let chars = 0;
	for (const file of files) {
		if (overflowsBatch(batch, chars, file.text)) {
			batches.push(batch);
			batch = [];
			chars = 0;
		}
		batch.push(file);
		chars += file.text.length;
	}
	if (batch.length > 0) {
		batches.push(batch);
	}
	return batches;
}

interface QueuedWork {
	run: () => Promise<unknown>;
	replay: boolean;
	resolve: (value: unknown) => void;
	reject: (error: unknown) => void;
}

export class EngineWorkspace {
	/** URIs whose text the engine currently holds; replay reloads exactly these. */
	private readonly indexed = new Set<string>();
	/** Cached projections restored without text; replay upserts these instead of reading. */
	private readonly restored = new Map<string, FileIndex>();
	/** One queue per priority class; interactive > demand > background. */
	private readonly queues: Record<WorkPriority, QueuedWork[]> = { interactive: [], demand: [], background: [] };
	private readonly idleWaiters: Array<() => void> = [];
	private active = false;
	private stale = false;

	constructor(
		private readonly engine: WorkspaceEngine,
		private readonly reload: WorkspaceReload
	) {
		engine.onDidChangeState?.((change) => {
			if (change.state === 'running') {
				this.stale = true;
			}
		});
	}

	public dispose(): void {
		this.indexed.clear();
		this.restored.clear();
	}

	public load(uri: string, text: string, priority?: WorkPriority): Promise<FileIndex> {
		return this.schedule(
			async () => {
				const file = await this.engine.loadWorkspace(uri, text, priority);
				this.indexed.add(uri);
				this.restored.delete(uri);
				return file;
			},
			true,
			priority
		);
	}

	/** Parses a document for a read-only feature; it never enters the workspace. */
	public parse(uri: string, text: string): Promise<FileIndex> {
		return this.schedule(() => this.engine.parseWorkspaceFile(uri, text), false);
	}

	/** Restores cached projections without text; replay re-upserts them. */
	public upsert(files: readonly FileIndex[]): Promise<void> {
		return this.schedule(async () => {
			if (files.length === 0) {
				return;
			}
			await this.engine.upsertWorkspace(files);
			for (const file of files) {
				this.restored.set(file.uri, file);
				this.indexed.delete(file.uri);
			}
		});
	}

	/** Replaces the whole workspace with these texts and remembers their URIs. */
	public loadMany(
		files: readonly { uri: string; text: string }[],
		reset = true,
		priority?: WorkPriority
	): Promise<FileIndex[]> {
		return this.schedule(
			async () => {
				const loaded = await this.loadBatches(files, reset, priority);
				if (reset) {
					this.indexed.clear();
					this.restored.clear();
				}
				for (const file of files) {
					this.indexed.add(file.uri);
					this.restored.delete(file.uri);
				}
				return loaded;
			},
			true,
			priority
		);
	}

	public snapshot(): Promise<FileIndex[]> {
		return this.schedule(() => this.engine.workspaceSnapshot());
	}

	public remove(uri: string): Promise<void> {
		return this.schedule(async () => {
			await this.engine.removeWorkspace(uri);
			this.indexed.delete(uri);
			this.restored.delete(uri);
		});
	}

	public definitionCandidateCount(rawPath: string): Promise<number> {
		return this.schedule(() => this.engine.workspaceDefinitionCandidateCount(rawPath));
	}

	public resolveTarget(
		targetPath: string,
		targetDest?: string,
		sourceFile?: string
	): Promise<ElementResolution> {
		return this.schedule(() =>
			this.engine.resolveWorkspaceTarget(targetPath, targetDest, sourceFile)
		);
	}

	public referencesFor(target: IndexElement): Promise<IndexReference[]> {
		return this.schedule(() => this.engine.workspaceReferencesFor(target));
	}

	public definition(definitionRef: string): Promise<DefinitionInfo | undefined> {
		return this.schedule(() => this.engine.workspaceDefinition(definitionRef));
	}

	public definitionEntry(rawPath: string): Promise<IndexDefinition | undefined> {
		return this.schedule(() => this.engine.workspaceDefinitionEntry(rawPath));
	}

	public definitionUsers(definitionPath: string): Promise<Array<IndexElement | IndexReference>> {
		return this.schedule(() => this.engine.workspaceDefinitionUsers(definitionPath));
	}

	/** Resolves after every queued operation has run. */
	public whenIdle(): Promise<void> {
		if (!this.active && this.queues.interactive.length + this.queues.demand.length + this.queues.background.length === 0) {
			return Promise.resolve();
		}
		return new Promise<void>((resolve) => this.idleWaiters.push(resolve));
	}

	/** Loads every batch; the workspace is replaced on the first one when `reset`. */
	private async loadBatches(
		files: readonly { uri: string; text: string }[],
		reset: boolean,
		priority?: WorkPriority
	): Promise<FileIndex[]> {
		const batches = batchTexts(files);
		if (batches.length === 0) {
			if (reset) {
				await this.engine.loadWorkspaceMany([], true, priority);
			}
			return [];
		}
		const loaded: FileIndex[] = [];
		for (const [index, batch] of batches.entries()) {
			loaded.push(...(await this.engine.loadWorkspaceMany(batch, reset && index === 0, priority)));
		}
		return loaded;
	}

	/** Re-reads the indexed files and replaces the restarted engine's workspace. */
	private async replay(): Promise<void> {
		const uris = [...this.indexed];
		const restored = [...this.restored.values()];
		const texts = await this.reload(uris);
		await this.loadBatches(texts, true);
		this.indexed.clear();
		for (const file of texts) {
			this.indexed.add(file.uri);
		}
		if (restored.length > 0) {
			await this.engine.upsertWorkspace(restored);
			for (const file of restored) {
				this.restored.set(file.uri, file);
				this.indexed.delete(file.uri);
			}
		}
	}

	private async replayIfStale(replay: boolean): Promise<boolean> {
		if (!replay || !this.stale) {
			return false;
		}
		await this.replay();
		this.stale = false;
		return true;
	}

	private schedule<T>(
		run: () => Promise<T>,
		replay = true,
		priority: WorkPriority = 'background'
	): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			this.queues[priority].push({
				run: run as () => Promise<unknown>,
				replay,
				resolve: resolve as (value: unknown) => void,
				reject
			});
			this.pump();
		});
	}

	private pump(): void {
		if (this.active) {
			return;
		}
		const next =
			this.queues.interactive.shift() ??
			this.queues.demand.shift() ??
			this.queues.background.shift();
		if (next === undefined) {
			for (const wake of this.idleWaiters.splice(0)) {
				wake();
			}
			return;
		}
		this.active = true;
		void this.run(next).then(
			(value) => {
				this.active = false;
				next.resolve(value);
				this.pump();
			},
			(error: unknown) => {
				// A failed operation must not poison the queue; the state listener marks
				// the process stale and the next request replays in order.
				this.active = false;
				next.reject(error);
				this.pump();
			}
		);
	}

	private async run(next: QueuedWork): Promise<unknown> {
		let replayed = false;
		try {
			replayed = await this.replayIfStale(next.replay);
			return await next.run();
		} catch (error) {
			// A failed replay keeps the stale flag set; retry once so the answer is
			// never silently read from a workspace the host did not rebuild.
			if (!replayed && (await this.replayIfStale(true))) {
				return await next.run();
			}
			throw error;
		}
	}
}
