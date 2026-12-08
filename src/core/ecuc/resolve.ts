/**
 * Same-file reference resolution.
 *
 * A raw reference is resolved against the model's `pathIndex` by exact key
 * first, then by the longest suffix that ends on a segment boundary. The
 * reference list in a real document is long and the path index is large, so
 * the suffix rule is indexed once per model instead of scanning every key per
 * reference (that scan was 94.4% of `buildRows` self time).
 */
import { Range } from './model';

interface PathEntry {
	path: string;
	range: Range;
}

/** A `pathIndex` plus a bucket per last segment, built once per model. */
export interface PathLookup {
	exact: Map<string, Range>;
	byLastSegment: Map<string, PathEntry[]>;
}

/** Non-empty `/`-separated segments of the raw path. */
function pathSegments(rawPath: string): string[] {
	return rawPath.split('/').filter((s) => s.length > 0);
}

/** The `/`-joined suffix of `segments` starting at `start`. */
function pathCandidate(segments: readonly string[], start: number): string {
	return '/' + segments.slice(start).join('/');
}

/**
 * Indexes every path by its last segment. A candidate suffix always ends with
 * the raw path's final segment, so only its bucket can contain a match.
 */
export function buildPathLookup(index: Map<string, Range>): PathLookup {
	const exact = new Map<string, Range>();
	const byLastSegment = new Map<string, PathEntry[]>();
	for (const [path, range] of index) {
		exact.set(path, range);
		const last = path.slice(path.lastIndexOf('/') + 1);
		const bucket = byLastSegment.get(last);
		if (bucket === undefined) {
			byLastSegment.set(last, [{ path, range }]);
		} else {
			bucket.push({ path, range });
		}
	}
	return { exact, byLastSegment };
}

const lookupCache = new WeakMap<Map<string, Range>, PathLookup>();

/**
 * The lookup for one model's `pathIndex`. Cached because callers such as
 * reference following resolve one path at a time against the same index.
 */
export function pathLookupOf(index: Map<string, Range>): PathLookup {
	const cached = lookupCache.get(index);
	if (cached !== undefined) {
		return cached;
	}
	const lookup = buildPathLookup(index);
	lookupCache.set(index, lookup);
	return lookup;
}

/** One candidate against the bucket: a range, `ambiguous`, or no match. */
function suffixMatch(bucket: readonly PathEntry[], candidate: string): Range | 'ambiguous' | undefined {
	let match: Range | undefined;
	for (const entry of bucket) {
		// `candidate` starts with '/', so `endsWith` can only match on a
		// segment boundary.
		if (!entry.path.endsWith(candidate)) {
			continue;
		}
		if (match !== undefined) {
			return 'ambiguous';
		}
		match = entry.range;
	}
	return match;
}

/** Exact key first, then the unique suffix for one candidate segment. */
function matchCandidate(lookup: PathLookup, bucket: readonly PathEntry[], candidate: string): Range | 'ambiguous' | 'none' {
	const exact = lookup.exact.get(candidate);
	if (exact !== undefined) {
		return exact;
	}
	return suffixMatch(bucket, candidate) ?? 'none';
}

/** Candidate suffixes from longest to shortest; ambiguity refuses to guess. */
function matchPath(lookup: PathLookup, bucket: readonly PathEntry[], segments: readonly string[]): Range | undefined {
	for (let start = 0; start < segments.length; start++) {
		const found = matchCandidate(lookup, bucket, pathCandidate(segments, start));
		if (found !== 'none') {
			return found === 'ambiguous' ? undefined : found;
		}
	}
	return undefined;
}

/** Exact key, then the longest unique suffix; an ambiguous suffix refuses to guess. */
export function resolvePath(lookup: PathLookup, rawPath: string): Range | undefined {
	const segments = pathSegments(rawPath);
	const last = segments[segments.length - 1];
	if (last === undefined) {
		return undefined;
	}
	const bucket = lookup.byLastSegment.get(last);
	return bucket === undefined ? undefined : matchPath(lookup, bucket, segments);
}
