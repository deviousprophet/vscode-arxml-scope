/**
 * Read-only projection of an engine workspace snapshot.
 *
 * The engine owns parsing, the workspace and the lookups. Validation still runs
 * in TypeScript, so it asks for the engine's `FileIndex[]` and wraps it in this
 * minimal view: no file contributions are stored, updated or mirrored here.
 */
import type { FileIndex, IndexDefinition, IndexElement, IndexReference } from './indexModel';

export interface IndexSubscription {
	dispose(): void;
}

/** One element lookup, with the refusal reason and copy list kept for the caller. */
export type ElementResolution =
	| { ok: true; element: IndexElement; copies: readonly IndexElement[] }
	| { ok: false; reason: 'absent' | 'ambiguous'; path: string }
	| { ok: false; reason: 'dest-mismatch'; path: string; element: IndexElement; actualKind: IndexElement['kind'] };

/** One reference lookup, with the source reference kept for diagnostics. */
export type ReferenceResolution =
	| { ok: true; element: IndexElement; copies: readonly IndexElement[]; reference: IndexReference }
	| {
			ok: false;
			reason: 'no-target' | 'absent' | 'ambiguous' | 'dest-mismatch';
			reference: IndexReference;
			target?: string;
			actualKind?: IndexElement['kind'];
	  };

/** The lookup surface the validation rules consume. */
export interface WorkspaceView {
	fileList(): readonly FileIndex[];
	definitionEntry(definitionRef: string): IndexDefinition | undefined;
	definitionCandidateCount(definitionRef: string): number;
	resolveReference(reference: IndexReference): ReferenceResolution;
}

/** Wraps one engine snapshot in the read-only view the validation rules consume. */
export function createWorkspaceView(files: readonly FileIndex[]): WorkspaceView {
	const list = [...files];
	const elements = buildLookup(
		list.flatMap((file) => file.elements),
		(element) => element.path
	);
	const definitions = buildLookup(
		list.flatMap((file) => file.definitions),
		(definition) => definition.path
	);
	const definitionEntry = (definitionRef: string): IndexDefinition | undefined => resolve(definitions, definitionRef);
	return {
		fileList: () => list,
		definitionEntry,
		definitionCandidateCount: (definitionRef) => resolveDetailed(definitions, definitionRef).candidates?.length ?? 0,
		resolveReference(reference) {
			const raw = reference.targetRawPath ?? '';
			if (raw === '') {
				return { ok: false, reason: 'no-target', reference };
			}
			const resolution = resolveTarget(elements, raw, reference.targetDest, reference.file);
			if (resolution.ok) {
				return { ok: true, element: resolution.element, copies: resolution.copies, reference };
			}
			return failedReference(resolution, reference, raw);
		}
	};
}

function suffixKeys(path: string): string[] {
	const segments = splitPath(path);
	return segments.map((_, start) => '/' + segments.slice(start).join('/'));
}

function indexItem<T>(
	lookup: PathLookup<T>,
	item: T,
	pathOf: (item: T) => string | undefined
): void {
	const path = pathOf(item);
	if (path === undefined) {
		return;
	}
	const keys = suffixKeys(path);
	if (keys.length === 0) {
		return;
	}
	addEntry(lookup.exact, keys[0], item);
	for (const key of keys) {
		addEntry(lookup.suffix, key, item);
	}
}

/**
 * Builds the two candidate maps. Exact keys keep the full path; suffix keys keep
 * every suffix. A unique path has a one-element array; only repeated paths grow.
 */
function buildLookup<T>(items: readonly T[], pathOf: (item: T) => string | undefined): PathLookup<T> {
	const lookup: PathLookup<T> = { exact: new Map(), suffix: new Map() };
	for (const item of items) {
		indexItem(lookup, item, pathOf);
	}
	return lookup;
}

function addEntry<T>(map: Map<string, T[]>, key: string, item: T): void {
	const existing = map.get(key);
	if (existing === undefined) {
		map.set(key, [item]);
	} else {
		existing.push(item);
	}
}

function resolveTarget(
	elements: PathLookup<IndexElement>,
	rawPath: string,
	dest: string | undefined,
	sourceFile: string | undefined
): ElementResolution {
	const resolved = resolveDetailed(elements, rawPath);
	if (resolved.candidates === undefined) {
		return { ok: false, reason: 'absent', path: rawPath };
	}
	return narrowTarget(resolved.candidates, rawPath, dest, sourceFile);
}

function resolve<T>(lookup: PathLookup<T>, rawPath: string): T | undefined {
	const resolved = resolveDetailed(lookup, rawPath);
	return resolved.candidates?.length === 1 ? resolved.candidates[0] : undefined;
}

type Resolved<T> = { candidates?: T[] };

/** One element lookup that did not find a usable target. */
type FailedElementResolution = Exclude<ElementResolution, { ok: true }>;

/** Narrows the candidates to the `DEST` kind and applies the copy rule. */
function narrowTarget(
	candidates: readonly IndexElement[],
	rawPath: string,
	dest: string | undefined,
	sourceFile: string | undefined
): ElementResolution {
	const matching = filterByDest(candidates, dest);
	if (matching.length === 0) {
		const first = candidates[0];
		return { ok: false, reason: 'dest-mismatch', path: rawPath, element: first, actualKind: first.kind };
	}
	const copies = copiesFor(matching, sourceFile);
	if (copies === undefined) {
		return { ok: false, reason: 'ambiguous', path: rawPath };
	}
	return { ok: true, element: copies[0], copies };
}

/** The candidates whose kind matches the path-bearing `DEST`, when it names one. */
function filterByDest(candidates: readonly IndexElement[], dest: string | undefined): readonly IndexElement[] {
	const expected = expectedKind(dest);
	return expected === undefined ? candidates : candidates.filter((candidate) => candidate.kind === expected);
}

/** The refused reference, carrying the target and the mismatching kind when known. */
function failedReference(
	resolution: FailedElementResolution,
	reference: IndexReference,
	raw: string
): ReferenceResolution {
	const actual = resolution.reason === 'dest-mismatch' ? { actualKind: resolution.actualKind } : {};
	return { ok: false, reason: resolution.reason, reference, target: raw, ...actual };
}

function resolveDetailed<T>(lookup: PathLookup<T>, rawPath: string): Resolved<T> {
	const segments = splitPath(rawPath);
	for (let start = 0; start < segments.length; start++) {
		const candidate = '/' + segments.slice(start).join('/');
		const exact = lookup.exact.get(candidate);
		if (exact !== undefined) {
			return { candidates: exact };
		}
		const suffix = lookup.suffix.get(candidate);
		if (suffix !== undefined) {
			return { candidates: suffix };
		}
	}
	return {};
}

/** The candidate list for navigation, or `undefined` when the copies do not agree. */
function copiesFor(candidates: readonly IndexElement[], sourceFile: string | undefined): IndexElement[] | undefined {
	if (candidates.length === 1) {
		return [candidates[0]];
	}
	if (!copiesOfOneIdentity(candidates)) {
		return undefined;
	}
	return orderedCopies(candidates, sourceFile);
}

/** The agreed copies, with the source file's own copy first. */
function orderedCopies(candidates: readonly IndexElement[], sourceFile: string | undefined): IndexElement[] {
	const local = candidates.filter((candidate) => candidate.file === sourceFile);
	if (local.length > 1) {
		return [...sortCopies(local), ...sortCopies(candidates.filter((candidate) => candidate.file !== sourceFile))];
	}
	if (local.length === 1) {
		return [local[0], ...sortCopies(candidates.filter((candidate) => candidate !== local[0]))];
	}
	return sortCopies(candidates);
}

function copiesOfOneIdentity(candidates: readonly IndexElement[]): boolean {
	const first = candidates[0];
	return candidates.every(
		(candidate) => candidate.kind === first.kind && candidate.definitionRef === first.definitionRef
	);
}

function sortCopies(candidates: readonly IndexElement[]): IndexElement[] {
	return [...candidates].sort(
		(left, right) =>
			left.file.localeCompare(right.file) || left.range.start - right.range.start || left.range.end - right.range.end
	);
}

/** The element kind a path-bearing `DEST` names, or `undefined` when it is not checked. */
function expectedKind(dest: string | undefined): IndexElement['kind'] | undefined {
	switch (dest) {
		case 'ECUC-MODULE-CONFIGURATION-VALUES':
			return 'module';
		case 'ECUC-CONTAINER-VALUE':
			return 'container';
		default:
			return undefined;
	}
}

function splitPath(path: string): string[] {
	return path
		.trim()
		.split('/')
		.filter((segment) => segment.length > 0);
}

interface PathLookup<T> {
	exact: Map<string, T[]>;
	suffix: Map<string, T[]>;
}
