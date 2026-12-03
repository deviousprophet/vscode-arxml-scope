/**
 * Pairing for the two-folder compare. Both folders are scanned by the host;
 * this module only pairs repository-relative paths independently of the file
 * system so the pairing and counts stay testable.
 */

export interface FolderSideEntry {
	/** Folder-relative path with forward slashes. */
	relativePath: string;
	/** Stable content hash; only equality matters. */
	hash: string;
}

type FolderPairStatus = 'changed' | 'added' | 'removed' | 'unchanged';

export interface FolderPair {
	relativePath: string;
	left?: FolderSideEntry;
	right?: FolderSideEntry;
	status: FolderPairStatus;
}

interface FolderPairCounts {
	changed: number;
	added: number;
	removed: number;
	unchanged: number;
	total: number;
}

/** Pairs entries by relative path; a side that exists only once is added or removed. */
function pairStatus(left: FolderSideEntry | undefined, right: FolderSideEntry | undefined): FolderPairStatus {
	if (!left) {
		return 'added';
	}
	if (!right) {
		return 'removed';
	}
	return left.hash === right.hash ? 'unchanged' : 'changed';
}

export function pairFolderEntries(
	left: readonly FolderSideEntry[],
	right: readonly FolderSideEntry[]
): FolderPair[] {
	const leftByPath = new Map(left.map((entry) => [entry.relativePath, entry]));
	const rightByPath = new Map(right.map((entry) => [entry.relativePath, entry]));
	const paths = [...new Set([...leftByPath.keys(), ...rightByPath.keys()])].sort((a, b) => a.localeCompare(b));
	return paths.map((relativePath) => {
		const leftEntry = leftByPath.get(relativePath);
		const rightEntry = rightByPath.get(relativePath);
		return {
			relativePath,
			left: leftEntry,
			right: rightEntry,
			status: pairStatus(leftEntry, rightEntry)
		};
	});
}

/** Counts the pairs by status. */
export function folderPairCounts(pairs: readonly FolderPair[]): FolderPairCounts {
	const counts: FolderPairCounts = { changed: 0, added: 0, removed: 0, unchanged: 0, total: pairs.length };
	for (const pair of pairs) {
		counts[pair.status] += 1;
	}
	return counts;
}
