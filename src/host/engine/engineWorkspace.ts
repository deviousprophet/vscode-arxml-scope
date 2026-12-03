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
import type { DefinitionInfo } from '../../core/index/definitions';
import type {
	FileIndex,
	IndexDefinition,
	IndexElement,
	IndexReference,
	IndexStats
} from '../../core/index/indexModel';
import type { ElementResolution } from '../../core/index/workspaceIndex';
import type { EngineStateListener } from './engineHealth';

/** The workspace-index surface the engine must expose. `CoreEngine` implements it. */
export interface WorkspaceEngine {
	replaceWorkspace(files: readonly FileIndex[]): Promise<void>;
	upsertWorkspace(file: FileIndex): Promise<void>;
	removeWorkspace(uri: string): Promise<void>;
	workspaceStats(): Promise<IndexStats>;
	workspaceElement(path: string): Promise<IndexElement | undefined>;
	resolveWorkspaceTarget(
		targetPath: string,
		targetDest?: string,
		sourceFile?: string
	): Promise<ElementResolution>;
	workspaceReferencesFor(target: IndexElement): Promise<IndexReference[]>;
	workspaceDefinition(definitionRef: string): Promise<DefinitionInfo | undefined>;
	workspaceDefinitionEntry(rawPath: string): Promise<IndexDefinition | undefined>;
	workspaceDefinitionCandidateCount(rawPath: string): Promise<number>;
	workspaceDefinitionUsers(definitionPath: string): Promise<Array<IndexElement | IndexReference>>;
	onDidChangeState?(listener: EngineStateListener): { dispose(): void };
}

export class EngineWorkspace {
	/** A new process starts with an empty workspace; the first request replays. */
	private stale = true;
	private tail: Promise<void> = Promise.resolve();
	private readonly subscription?: { dispose(): void };

	constructor(
		private readonly engine: WorkspaceEngine,
		private readonly snapshot: () => readonly FileIndex[]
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

	public remove(uri: string): Promise<void> {
		return this.schedule(() => this.engine.removeWorkspace(uri));
	}

	public stats(): Promise<IndexStats> {
		return this.schedule(() => this.engine.workspaceStats());
	}

	public element(path: string): Promise<IndexElement | undefined> {
		return this.schedule(() => this.engine.workspaceElement(path));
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

	public definitionCandidateCount(rawPath: string): Promise<number> {
		return this.schedule(() => this.engine.workspaceDefinitionCandidateCount(rawPath));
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

	private schedule<T>(run: () => Promise<T>, replay = true): Promise<T> {
		const next = this.tail.then(async () => {
			if (replay && this.stale) {
				await this.engine.replaceWorkspace(this.snapshot());
				this.stale = false;
			}
			const result = await run();
			// A crash can install a new process while the request is in flight, and
			// the state listener marks the workspace stale without the reply noticing.
			// Replay once and repeat the (idempotent) operation so the answer is not
			// silently read from the new, empty workspace.
			if (replay && this.stale) {
				await this.engine.replaceWorkspace(this.snapshot());
				this.stale = false;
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
