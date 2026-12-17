/**
 * A controllable `IndexService` for validation-lifecycle tests: no engine, no
 * background scan. It exposes the same notification/snapshot/idle surface the
 * real service has and lets a test settle each snapshot by hand.
 */
import type { FileIndex, IndexDefinition, IndexElement, IndexReference } from '../../core/index/indexModel';
import type { IndexSubscription } from '../../core/index/workspaceView';

interface PendingSnapshot {
	resolve(files: readonly FileIndex[]): void;
	reject(error: Error): void;
}

/** The fake's public surface; tests hold one of these, not its live state. */
export interface FakeIndexService {
	/** Number of `snapshotAsync` calls, including resolved ones. */
	readonly snapshotCalls: number;
	readonly idleCalls: number;
	/** What `whenEngineIndexSynced` reports: `false` models a busy queue. */
	synced: boolean;
	/** What `rebuildIncomplete` reports: `true` models a multi-window build in progress. */
	rebuildIncomplete: boolean;
	/** Monotonic index revision used by the validation revision gate. */
	revision: number;
	/** Files the validation pass should process first (the demand set). */
	demandFiles: Set<string>;
	demandSet(): Set<string>;
	subscribe(listener: () => void): IndexSubscription;
	/** Emits one index notification, like the real service after a rebuild. */
	notify(): void;
	snapshotAsync(): Promise<readonly FileIndex[]>;
	whenEngineIndexSynced(options?: { timeoutMs?: number }): Promise<boolean>;
	/** Settles the oldest outstanding snapshot with `files`. */
	resolveNext(files: readonly FileIndex[]): void;
	/** Rejects the oldest outstanding snapshot with `error`. */
	rejectNext(error: Error): void;
	dispose(): void;
}

/** One index contribution with everything optional except the identity. */
export function fakeFile(
	uri: string,
	elements: IndexElement[] = [],
	references: IndexReference[] = [],
	definitions: IndexDefinition[] = []
): FileIndex {
	return {
		uri,
		packages: [],
		lineStarts: [0],
		elements,
		references,
		definitions,
	};
}

export function createFakeIndexService(): FakeIndexService {
	let listener: (() => void) | undefined;
	const pending: PendingSnapshot[] = [];
	const state = { snapshotCalls: 0, idleCalls: 0, synced: true, rebuildIncomplete: false, revision: 0 };
	const demandFiles = new Set<string>();
	const takePending = (): PendingSnapshot => {
		const next = pending.shift();
		if (next === undefined) {
			throw new Error('no snapshot is pending');
		}
		return next;
	};
	return {
		demandFiles,
		demandSet() {
			return new Set(demandFiles);
		},
		get snapshotCalls() {
			return state.snapshotCalls;
		},
		get idleCalls() {
			return state.idleCalls;
		},
		get synced() {
			return state.synced;
		},
		set synced(value: boolean) {
			state.synced = value;
		},
		get rebuildIncomplete() {
			return state.rebuildIncomplete;
		},
		set rebuildIncomplete(value: boolean) {
			state.rebuildIncomplete = value;
		},
		get revision() {
			return state.revision;
		},
		set revision(value: number) {
			state.revision = value;
		},
		subscribe(next: () => void): IndexSubscription {
			listener = next;
			return {
				dispose: () => {
					if (listener === next) {
						listener = undefined;
					}
				},
			};
		},
		notify(): void {
			listener?.();
		},
		snapshotAsync(): Promise<readonly FileIndex[]> {
			state.snapshotCalls++;
			return new Promise<readonly FileIndex[]>((resolve, reject) => {
				pending.push({ resolve, reject });
			});
		},
		async whenEngineIndexSynced(): Promise<boolean> {
			state.idleCalls++;
			return state.synced;
		},
		resolveNext(files: readonly FileIndex[]): void {
			takePending().resolve(files);
		},
		rejectNext(error: Error): void {
			takePending().reject(error);
		},
		dispose(): void {
			listener = undefined;
		},
	};
}
