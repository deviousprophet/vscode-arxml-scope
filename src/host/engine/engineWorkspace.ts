/**
 * The host-side client for the engine's workspace index.
 *
 * The engine owns the index; the host only forwards file contributions and asks
 * the navigation queries. The engine is a process, so a restart starts with an
 * empty workspace: `stale` is set on every state change and the next request
 * replays the host's snapshot once. Replay is lazy, like the document replay in
 * `EngineSupervisor`, so a crashed engine costs a restart and one replay, not a
 * rebuild on every transition.
 *
 * Mutations and queries run through one queue: a query cannot overtake an
 * upsert from the same read, and a replay always lands before the operation
 * that needed it.
 */
import type {
	FileIndex,
	IndexDefinition,
	IndexElement,
	IndexReference
} from '../../core/index/indexModel';
import type { ElementResolution } from '../../core/index/workspaceIndex';
import type { EngineStateListener } from './engineHealth';
import type { CoreEngine } from './coreEngine';

/** The workspace-index surface the engine must expose. `CoreEngine` implements it. */
export type WorkspaceEngine = Pick<
	CoreEngine,
	| 'replaceWorkspace'
	| 'upsertWorkspace'
	| 'loadWorkspace'
	| 'loadWorkspaceMany'
	| 'workspaceSnapshot'
	| 'removeWorkspace'
	| 'resolveWorkspaceTarget'
	| 'workspaceReferencesFor'
	| 'workspaceDefinitionEntry'
	| 'workspaceDefinitionCandidateCount'
	| 'workspaceDefinitionUsers'
> & {
	onDidChangeState?(listener: EngineStateListener): { dispose(): void };
};

/** Keep each bulk-load frame well under the 64 MiB protocol limit. */
const LOAD_BATCH_CHARS = 4 * 1024 * 1024;

function batchTexts(
	files: readonly { uri: string; text: string }[]
): Array<Array<{ uri: string; text: string }>> {
	const batches: Array<Array<{ uri: string; text: string }>> = [];
	let batch: Array<{ uri: string; text: string }> = [];
	let chars = 0;
	for (const file of files) {
		if (batch.length > 0 && chars + file.text.length > LOAD_BATCH_CHARS) {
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

export class EngineWorkspace {
	/** A new process starts with an empty workspace; the first request replays. */
	private stale = true;
	private tail: Promise<void> = Promise.resolve();
	private readonly subscription?: { dispose(): void };

	constructor(
		private readonly engine: WorkspaceEngine,
		private readonly snapshotFallback: () => readonly FileIndex[]
	) {
		this.subscription = engine.onDidChangeState?.(() => {
			this.stale = true;
		});
	}

	public dispose(): void {
		this.subscription?.dispose();
	}

	/** Replaces the whole engine workspace; the snapshot already is the truth. */
	public replaceAll(files: readonly FileIndex[]): Promise<void> {
		return this.schedule(async () => {
			await this.engine.replaceWorkspace(files);
			this.stale = false;
		}, false);
	}

	public upsert(file: FileIndex): Promise<void> {
		return this.schedule(() => this.engine.upsertWorkspace(file));
	}

	/** Parses one text in the engine and mirrors the returned projection. */
	public load(uri: string, text: string): Promise<FileIndex> {
		return this.schedule(() => this.engine.loadWorkspace(uri, text));
	}

	/** Bulk replace, split into frame-sized batches; mirrors each batch's projection. */
	public async loadMany(files: readonly { uri: string; text: string }[]): Promise<FileIndex[]> {
		const batches = batchTexts(files);
		if (batches.length === 0) {
			await this.schedule(() => this.engine.loadWorkspaceMany([], true));
			return [];
		}
		const loaded: FileIndex[] = [];
		for (const [index, batch] of batches.entries()) {
			const files = await this.schedule(() => this.engine.loadWorkspaceMany(batch, index === 0));
			loaded.push(...files);
		}
		return loaded;
	}

	/** The engine's `FileIndex[]` snapshot, read-only for validation. */
	public snapshot(): Promise<FileIndex[]> {
		return this.schedule(() => this.engine.workspaceSnapshot());
	}

	public definitionCandidateCount(rawPath: string): Promise<number> {
		return this.schedule(() => this.engine.workspaceDefinitionCandidateCount(rawPath));
	}

	public remove(uri: string): Promise<void> {
		return this.schedule(() => this.engine.removeWorkspace(uri));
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

	public definitionEntry(rawPath: string): Promise<IndexDefinition | undefined> {
		return this.schedule(() => this.engine.workspaceDefinitionEntry(rawPath));
	}

	public definitionUsers(
		definitionPath: string
	): Promise<Array<IndexElement | IndexReference>> {
		return this.schedule(() => this.engine.workspaceDefinitionUsers(definitionPath));
	}

	/** Resolves after every queued operation has run; used by tests and shutdown. */
	public whenIdle(): Promise<void> {
		return this.tail;
	}

	private async replayIfStale(replay: boolean): Promise<boolean> {
		if (!replay || !this.stale) {
			return false;
		}
		await this.engine.replaceWorkspace(this.snapshotFallback());
		this.stale = false;
		return true;
	}

	private schedule<T>(run: () => Promise<T>, replay = true): Promise<T> {
		const next = this.tail.then(async () => {
			await this.replayIfStale(replay);
			const result = await run();
			// A crash can install a new process while the request is in flight, and
			// the state listener marks the workspace stale without the reply noticing.
			// Replay once and repeat the (idempotent) operation so the answer is not
			// silently read from the new, empty workspace.
			if (await this.replayIfStale(replay)) {
				return run();
			}
			return result;
		});
		// A failed operation must not poison the queue; the state listener marks
		// the process stale and the next request replays in order.
		this.tail = next.then(
			() => undefined,
			() => undefined
		);
		return next;
	}
}
