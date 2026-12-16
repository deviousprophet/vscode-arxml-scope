/**
 * Page-side find request lifecycle: cache, dedup keys, request ids and deadlines.
 *
 * Every posted `find` either receives a host `findResult` or reaches the page
 * deadline, and every key entered in the dedup set has an exit. A late answer for
 * a settled or invalidated request id is ignored.
 */
import type { FindMatch, FindOptions, FindResult } from '../../core/searchModel';

export const FIND_TIMEOUT_MS = 35_000;
export const FIND_HINT_MS = 2_000;

export interface NativeFindQuery {
	query: string;
	options: FindOptions;
}

export interface FindRequestLifecycleHandlers<TMatches> {
	/** Convert a host result to page matches; an error has no matches. */
	toMatches(result: FindResult, error: string | undefined): TMatches[];
	/** Post one `find` request to the host. */
	post(requestId: number, query: string, options: FindOptions): void;
	/** The answer changed the cached matches for a query. */
	refresh(query: string, options: FindOptions): void;
	/** Report one error or timeout in the Details status. */
	reportError(message: string): void;
	/** Show the non-blocking hint while a request is still unanswered. */
	reportHint(): void;
	/** The page's current document revision. */
	currentRevision(): number;
}

export function nativeFindKey(query: string, options: FindOptions): string {
	return `${options.caseSensitive ? 1 : 0}|${options.wholeWord ? 1 : 0}|${options.regex ? 1 : 0}|${query}`;
}

interface RequestTimers {
	hint: ReturnType<typeof setTimeout>;
	deadline: ReturnType<typeof setTimeout>;
}

interface CachedNativeFind<TMatches> {
	matches: TMatches[];
	revision: number;
}

export class FindRequestLifecycle<TMatches> {
	private readonly cache = new Map<string, CachedNativeFind<TMatches>>();
	private readonly queries = new Map<string, NativeFindQuery>();
	private readonly requested = new Set<string>();
	private readonly requests = new Map<number, string>();
	private readonly timers = new Map<number, RequestTimers>();
	private nextRequestId = 0;

	constructor(private readonly handlers: FindRequestLifecycleHandlers<TMatches>) {}

	/** Cached page matches, or an empty set before the host has answered. */
	matches(query: string, options: FindOptions): TMatches[] {
		return this.freshEntry(nativeFindKey(query, options))?.matches ?? [];
	}

	/** Post `query` once until it is answered, times out or is invalidated. */
	request(query: string, options: FindOptions): void {
		if (query === '') {
			return;
		}
		const key = nativeFindKey(query, options);
		if (this.freshEntry(key) !== undefined || this.requested.has(key)) {
			return;
		}
		this.requested.add(key);
		this.queries.set(key, { query, options });
		const requestId = (this.nextRequestId += 1);
		this.requests.set(requestId, key);
		this.armTimers(requestId);
		this.handlers.post(requestId, query, options);
	}

	/** Settle one posted request with the host answer; unknown ids are ignored. */
	applyResult(requestId: number, result: FindResult, error?: string): void {
		const query = this.settleNativeFind(requestId, result, error);
		if (query === undefined) {
			return;
		}
		if (error !== undefined) {
			this.handlers.reportError(error);
		}
		const key = nativeFindKey(query.query, query.options);
		const current = this.handlers.currentRevision();
		if (result.revision !== undefined && result.revision < current) {
			// Drop a stale scan and let the visible query re-ask at the current revision.
			this.cache.delete(key);
			this.handlers.refresh(query.query, query.options);
			return;
		}
		const revision = result.revision ?? current;
		this.cache.set(key, { matches: this.handlers.toMatches(result, error), revision });
		this.handlers.refresh(query.query, query.options);
	}

	/** Cache entry at or beyond the page's current document revision. */
	private freshEntry(key: string): CachedNativeFind<TMatches> | undefined {
		const entry = this.cache.get(key);
		if (entry === undefined) {
			return undefined;
		}
		if (entry.revision < this.handlers.currentRevision()) {
			this.cache.delete(key);
			return undefined;
		}
		return entry;
	}

	/** Drop every cached answer, pending request and timer. */
	invalidate(): void {
		this.cache.clear();
		this.queries.clear();
		this.requested.clear();
		this.requests.clear();
		for (const timers of this.timers.values()) {
			this.clearTimers(timers);
		}
		this.timers.clear();
	}

	/** Number of posted requests still waiting for an answer or deadline. */
	pendingCount(): number {
		return this.requests.size;
	}

	/** The only exit for a request id: clears its dedup key and timers. */
	private settleNativeFind(
		requestId: number,
		_result: FindResult | undefined,
		_error?: string
	): NativeFindQuery | undefined {
		const key = this.requests.get(requestId);
		if (key === undefined) {
			return undefined;
		}
		this.requests.delete(requestId);
		this.requested.delete(key);
		const timers = this.timers.get(requestId);
		if (timers !== undefined) {
			this.clearTimers(timers);
			this.timers.delete(requestId);
		}
		return this.queries.get(key);
	}

	private armTimers(requestId: number): void {
		const hint = setTimeout(() => {
			if (this.requests.has(requestId)) {
				this.handlers.reportHint();
			}
		}, FIND_HINT_MS);
		const deadline = setTimeout(() => this.timeoutNativeFind(requestId), FIND_TIMEOUT_MS);
		this.timers.set(requestId, { hint, deadline });
	}

	private timeoutNativeFind(requestId: number): void {
		const result: FindResult = { matches: [], total: 0, limited: false };
		const query = this.settleNativeFind(requestId, result, 'Search timed out');
		if (query === undefined) {
			return;
		}
		this.cache.delete(nativeFindKey(query.query, query.options));
		this.handlers.reportError('Search timed out');
	}

	private clearTimers(timers: RequestTimers): void {
		clearTimeout(timers.hint);
		clearTimeout(timers.deadline);
	}
}
