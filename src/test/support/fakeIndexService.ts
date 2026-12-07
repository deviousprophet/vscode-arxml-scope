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

export class FakeIndexService {
	private listener?: () => void;
	private readonly pending: PendingSnapshot[] = [];
	/** Number of `snapshotAsync` calls, including resolved ones. */
	snapshotCalls = 0;
	idleCalls = 0;
	/** What `whenEngineIndexSynced` reports: `false` models a busy queue. */
	synced = true;

	subscribe(listener: () => void): IndexSubscription {
		this.listener = listener;
		return {
			dispose: () => {
				if (this.listener === listener) {
					this.listener = undefined;
				}
			},
		};
	}

	/** Emits one index notification, like the real service after a rebuild. */
	notify(): void {
		this.listener?.();
	}

	snapshotAsync(): Promise<readonly FileIndex[]> {
		this.snapshotCalls++;
		return new Promise<readonly FileIndex[]>((resolve, reject) => {
			this.pending.push({ resolve, reject });
		});
	}

	async whenEngineIndexSynced(_options?: { timeoutMs?: number }): Promise<boolean> {
		this.idleCalls++;
		return this.synced;
	}

	/** Settles the oldest outstanding snapshot with `files`. */
	resolveNext(files: readonly FileIndex[]): void {
		const next = this.pending.shift();
		if (next === undefined) {
			throw new Error('no snapshot is pending');
		}
		next.resolve(files);
	}

	/** Rejects the oldest outstanding snapshot with `error`. */
	rejectNext(error: Error): void {
		const next = this.pending.shift();
		if (next === undefined) {
			throw new Error('no snapshot is pending');
		}
		next.reject(error);
	}

	dispose(): void {
		this.listener = undefined;
	}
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

/** A parameter value whose `DEFINITION-REF` points nowhere, one diagnostic per element. */
export function missingDefinitionElement(file: string, index: number): IndexElement {
	return {
		kind: 'parameter',
		sourcePath: `/Pack/Module/Container${index}`,
		definitionRef: `/Pack/Module/Container${index}/Missing${index}`,
		definitionDest: 'ECUC-INTEGER-PARAM-DEF',
		value: '1',
		file,
		range: { start: 0, end: 1 },
	};
}
