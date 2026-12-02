import type { EditField } from '../core/ecuc/editOrder';

/** One edit the ECUC editor itself wrote to the document. */
export interface EditorHistoryEntry {
	/** Node id before the edit; a rename can change it afterwards. */
	nodeId: string;
	/** Node id after a rename acknowledgement. */
	nextNodeId?: string;
	field: EditField;
	/** Accepted value before the edit. */
	before: string;
	/** Value the edit wrote. */
	after: string;
}

export interface EditorHistory {
	readonly entries: readonly EditorHistoryEntry[];
	/** Number of entries currently applied to the document. */
	readonly cursor: number;
	push(entry: EditorHistoryEntry): void;
	undo(): EditorHistoryEntry | undefined;
	redo(): EditorHistoryEntry | undefined;
	clear(): void;
}

/**
 * The editor-originated prefix of the document history. The document remains the
 * authority; this journal only predicts the next visual state for quick undo/redo.
 */
export function createEditorHistory(): EditorHistory {
	const entries: EditorHistoryEntry[] = [];
	let cursor = 0;
	return {
		get entries(): readonly EditorHistoryEntry[] {
			return entries;
		},
		get cursor(): number {
			return cursor;
		},
		push(entry: EditorHistoryEntry): void {
			// A new edit after an undo discards the redo tail, like a normal editor.
			entries.length = cursor;
			entries.push(entry);
			cursor = entries.length;
		},
		undo(): EditorHistoryEntry | undefined {
			if (cursor === 0) {
				return undefined;
			}
			cursor -= 1;
			return entries[cursor];
		},
		redo(): EditorHistoryEntry | undefined {
			if (cursor >= entries.length) {
				return undefined;
			}
			const entry = entries[cursor];
			cursor += 1;
			return entry;
		},
		clear(): void {
			entries.length = 0;
			cursor = 0;
		}
	};
}

/**
 * The row id an entry targets. Undo first looks for the id after a rename, redo for
 * the id before it; the other id is the fallback before the host re-keys the row.
 */
export function historyRowId(
	entry: EditorHistoryEntry,
	direction: 'undo' | 'redo',
	resolve: (id: string) => string | undefined
): string | undefined {
	if (direction === 'undo') {
		return resolvedId(entry.nextNodeId, resolve) ?? resolvedId(entry.nodeId, resolve);
	}
	return resolvedId(entry.nodeId, resolve) ?? resolvedId(entry.nextNodeId, resolve);
}

function resolvedId(
	id: string | undefined,
	resolve: (candidate: string) => string | undefined
): string | undefined {
	return id === undefined ? undefined : resolve(id);
}
